#!/usr/bin/env python3
"""Descoberta RFB/CNAE integrada ao banco único do CRM Aster."""

from __future__ import annotations

import json
import os
import sqlite3
import tempfile
from collections import Counter
from datetime import date
from pathlib import Path

import certifi
import psycopg
import requests

if __package__:
    from scripts.cnae_utils import normalized, secondary_cnae_codes, valid_cnae
    from scripts.discover_prospects import (
        COMPANY_FILES, ESTABLISHMENT_FILES, PROSPECT_SOURCE_NAME, SOURCE_NAME,
        clean_cnpj, download, latest_snapshot, read_domain, rows_from_zip,
    )
else:
    from cnae_utils import normalized, secondary_cnae_codes, valid_cnae
    from discover_prospects import (
        COMPANY_FILES, ESTABLISHMENT_FILES, PROSPECT_SOURCE_NAME, SOURCE_NAME,
        clean_cnpj, download, latest_snapshot, read_domain, rows_from_zip,
    )


def priority_for(score: int) -> str:
    return "high" if score >= 80 else "medium" if score >= 60 else "low"


def connect_options(database_url: str) -> dict:
    options = {"keepalives": 1, "keepalives_idle": 30, "keepalives_interval": 10, "keepalives_count": 5}
    if "sslmode=verify-full" in database_url:
        options["sslrootcert"] = certifi.where()
    return options


def prepare_stage(path: Path) -> sqlite3.Connection:
    db = sqlite3.connect(path)
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("PRAGMA synchronous=NORMAL")
    db.execute("""CREATE TABLE candidates (
      cnpj TEXT PRIMARY KEY, root TEXT NOT NULL, trade_name TEXT, primary_cnae TEXT NOT NULL,
      matched_cnae TEXT NOT NULL, opened_at TEXT, address TEXT, postal_code TEXT,
      city TEXT, state TEXT, phone TEXT, email TEXT, coverage_type TEXT,
      region_id TEXT, region_name TEXT, channel TEXT, latitude REAL, longitude REAL,
      score INTEGER NOT NULL
    )""")
    db.execute("CREATE INDEX candidates_score_idx ON candidates(score DESC,state,city)")
    return db


def main() -> None:
    database_url = os.environ.get("DATABASE_URL", "").strip()
    token = os.environ.get("RFB_SHARE_TOKEN", "").strip()
    max_prospects = max(1, min(25000, int(os.environ.get("DISCOVERY_MAX_PROSPECTS", "5000"))))
    max_cnaes = max(1, min(200, int(os.environ.get("DISCOVERY_MAX_CNAES", "40"))))
    if not database_url:
        raise RuntimeError("DATABASE_URL não configurada.")
    if not token:
        raise RuntimeError("RFB_SHARE_TOKEN não configurado.")

    session = requests.Session()
    session.headers.update({"User-Agent": "Grupo-ABR-CRM-Aster/2.0 (RFB-public-data)"})
    snapshot = latest_snapshot(session, token)
    snapshot_date = date.fromisoformat(f"{snapshot}-01")
    options = connect_options(database_url)
    run_id = None

    with psycopg.connect(database_url, **options) as pg:
        try:
            with pg.cursor() as cursor:
                cursor.execute("SELECT id FROM organizations ORDER BY created_at LIMIT 1")
                organization = cursor.fetchone()
                if not organization:
                    raise RuntimeError("Organização padrão não encontrada.")
                organization_id = organization[0]
                cursor.execute("""SELECT id,cnpj,display_name,trade_name,city,state,primary_cnae
                  FROM contacts WHERE organization_id=%s AND status<>'prospect'""", (organization_id,))
                customers = cursor.fetchall()
                known_cnpjs = {clean_cnpj(row[1]) for row in customers if clean_cnpj(row[1])}
                known_roots = {value[:8] for value in known_cnpjs}
                known_names = {(normalized(row[2]), normalized(row[4]), (row[5] or "").upper()) for row in customers if row[2] and row[4] and row[5]}
                known_names.update((normalized(row[3]), normalized(row[4]), (row[5] or "").upper()) for row in customers if row[3] and row[4] and row[5])
                cursor.execute("""SELECT cnae,description,source_customer_count,fit_score
                  FROM radar_cnae_curations WHERE review_status='approved'
                  ORDER BY fit_score DESC,source_customer_count DESC,cnae LIMIT %s""", (max_cnaes,))
                targets = {row[0]: {"description": row[1], "customers": int(row[2]), "fit": int(row[3])} for row in cursor.fetchall()}
                if not targets:
                    raise RuntimeError("Nenhum CNAE aprovado. Conclua a curadoria no Radar antes da descoberta.")
                cursor.execute("""SELECT rc.city,rc.state,rc.coverage_type,rc.latitude::float8,rc.longitude::float8,
                    r.id,r.name,r.channel
                  FROM commercial_region_cities rc JOIN commercial_regions r ON r.id=rc.region_id
                  WHERE r.organization_id=%s AND r.active""", (organization_id,))
                territories = {}
                for city, state, coverage, lat, lng, region_id, region_name, channel in cursor.fetchall():
                    key = (normalized(city), (state or "").upper())
                    candidate = {"coverage": coverage, "lat": lat, "lng": lng, "region_id": region_id, "region_name": region_name, "channel": channel}
                    current = territories.get(key)
                    if current is None or (channel == "retail" and coverage == "current"):
                        territories[key] = candidate
                if not territories:
                    raise RuntimeError("Nenhuma cidade da planilha de rotas está sincronizada.")
                if os.environ.get("DISCOVERY_PREFLIGHT") == "1":
                    print(json.dumps({"status": "ready", "snapshot": snapshot, "knownCustomers": len(known_cnpjs),
                      "targetCnaes": len(targets), "routeCities": len(territories)}, ensure_ascii=False), flush=True)
                    return
                cursor.execute("""INSERT INTO radar_prospect_discovery_runs
                  (organization_id,source_name,snapshot_date,known_customers,target_cnaes)
                  VALUES(%s,%s,%s,%s,%s) RETURNING id""", (organization_id, SOURCE_NAME, snapshot_date, len(known_cnpjs), len(targets)))
                run_id = cursor.fetchone()[0]
            pg.commit()

            with tempfile.TemporaryDirectory(prefix="crm-rfb-") as temporary:
                workdir = Path(temporary)
                municipalities = read_domain(session, token, snapshot, "Municipios.zip", workdir)
                cnae_descriptions = read_domain(session, token, snapshot, "Cnaes.zip", workdir)
                municipality_keys = {code: normalized(name) for code, name in municipalities.items()}
                stage = prepare_stage(workdir / "prospects.sqlite")
                regional_companies = 0
                for filename in ESTABLISHMENT_FILES:
                    target_file = workdir / filename
                    download(session, token, snapshot, filename, target_file)
                    batch = []
                    try:
                        for row in rows_from_zip(target_file):
                            if len(row) < 30 or row[5].strip() != "02":
                                continue
                            root = clean_cnpj(row[0])
                            if root in known_roots:
                                continue
                            cnpj = clean_cnpj("".join(row[:3]))
                            state = row[19].strip().upper()
                            territory = territories.get((municipality_keys.get(row[20].strip(), ""), state))
                            if not territory:
                                continue
                            codes = {code for code in {valid_cnae(row[11]), *secondary_cnae_codes(row[12])} if code in targets}
                            if not codes:
                                continue
                            matched = max(codes, key=lambda code: (targets[code]["fit"], targets[code]["customers"], code))
                            score = max(1, min(100, int(targets[matched]["fit"]) + (8 if territory["coverage"] == "current" else 0)))
                            address = " ".join(part.strip() for part in row[13:18] if part.strip())
                            phone = "".join(part.strip() for part in row[21:23] if part.strip()) or "".join(part.strip() for part in row[23:25] if part.strip())
                            batch.append((cnpj, root, row[4].strip(), valid_cnae(row[11]) or matched, matched,
                              row[10].strip() or None, address or None, row[18].strip() or None,
                              municipalities.get(row[20].strip(), ""), state, phone or None, row[27].strip() or None,
                              territory["coverage"], str(territory["region_id"]), territory["region_name"], territory["channel"],
                              territory["lat"], territory["lng"], score))
                            if len(batch) >= 5000:
                                stage.executemany("INSERT OR REPLACE INTO candidates VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", batch)
                                regional_companies += len(batch); batch.clear(); stage.commit()
                        if batch:
                            stage.executemany("INSERT OR REPLACE INTO candidates VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", batch)
                            regional_companies += len(batch); stage.commit()
                    finally:
                        target_file.unlink(missing_ok=True)

                selected = stage.execute("SELECT * FROM candidates ORDER BY score DESC,CASE coverage_type WHEN 'current' THEN 0 ELSE 1 END,state,city LIMIT ?", (max_prospects,)).fetchall()
                selected_roots = {row[1] for row in selected}
                companies = {}
                for filename in COMPANY_FILES:
                    target_file = workdir / filename
                    download(session, token, snapshot, filename, target_file)
                    try:
                        for row in rows_from_zip(target_file):
                            if len(row) >= 6 and clean_cnpj(row[0]) in selected_roots:
                                companies[clean_cnpj(row[0])] = (row[1].strip(), row[5].strip())
                    finally:
                        target_file.unlink(missing_ok=True)

                created = updated = opportunities = skipped = 0
                with pg.cursor() as cursor:
                    for item in selected:
                        (cnpj, root, trade_name, primary_cnae, matched_cnae, opened_at, address, postal_code,
                         city, state, phone, email, coverage, region_id, region_name, channel, lat, lng, score) = item
                        legal_name, company_size = companies.get(root, (trade_name or f"Empresa {cnpj}", "00"))
                        if (normalized(legal_name), normalized(city), state) in known_names or (trade_name and (normalized(trade_name), normalized(city), state) in known_names):
                            skipped += 1; continue
                        payload = {"priority": priority_for(score), "score": score, "confidence": 72,
                          "matchedCnae": matched_cnae, "sourceSnapshotDate": str(snapshot_date),
                          "companySize": company_size, "openedAt": opened_at, "coverageType": coverage,
                        }
                        cursor.execute("""UPDATE contacts SET display_name=%s,legal_name=%s,trade_name=%s,phone=coalesce(%s,phone),
                          email=coalesce(%s,email),address=%s,postal_code=%s,city=%s,state=%s,primary_cnae=%s,cnae_description=%s,
                          latitude=CASE WHEN coalesce(raw_data->'geocoding'->>'accuracy','') IN ('postal_code','address','rooftop') THEN latitude ELSE NULL END,
                          longitude=CASE WHEN coalesce(raw_data->'geocoding'->>'accuracy','') IN ('postal_code','address','rooftop') THEN longitude ELSE NULL END,
                          status='prospect',source_kind='radar_rfb',sales_channel=%s,
                          commercial_region_id=%s,region_name=%s,raw_data=coalesce(raw_data,'{}'::jsonb)||%s::jsonb,updated_at=now()
                          WHERE organization_id=%s AND status='prospect' AND regexp_replace(coalesce(cnpj,''),'\\D','','g')=%s RETURNING id""",
                          (trade_name or legal_name, legal_name, trade_name or None, phone, email, address, postal_code, city, state,
                           primary_cnae, cnae_descriptions.get(primary_cnae), channel, region_id, region_name,
                           json.dumps(payload, ensure_ascii=False), organization_id, cnpj))
                        row = cursor.fetchone()
                        if row: contact_id = row[0]; updated += 1
                        else:
                            cursor.execute("SELECT id FROM contacts WHERE organization_id=%s AND regexp_replace(coalesce(cnpj,''),'\\D','','g')=%s LIMIT 1", (organization_id, cnpj))
                            if cursor.fetchone():
                                skipped += 1
                                continue
                            cursor.execute("""INSERT INTO contacts(organization_id,display_name,legal_name,trade_name,cnpj,phone,email,
                              address,postal_code,city,state,primary_cnae,cnae_description,latitude,longitude,status,source_kind,
                              sales_channel,commercial_region_id,region_name,raw_data)
                              VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,'prospect','radar_rfb',%s,%s,%s,%s::jsonb) RETURNING id""",
                              (organization_id, trade_name or legal_name, legal_name, trade_name or None, cnpj, phone, email, address,
                               postal_code, city, state, primary_cnae, cnae_descriptions.get(primary_cnae), None, None, channel,
                               region_id, region_name, json.dumps(payload, ensure_ascii=False)))
                            contact_id = cursor.fetchone()[0]; created += 1
                    cursor.execute("""UPDATE radar_prospect_discovery_runs SET status='completed',regional_companies=%s,
                      prospects_created=%s,prospects_updated=%s,opportunities_created=%s,completed_at=now() WHERE id=%s""",
                      (regional_companies, created, updated, opportunities, run_id))
                pg.commit(); stage.close()
                print(json.dumps({"snapshot": snapshot, "knownCustomers": len(known_cnpjs), "targetCnaes": len(targets),
                  "regionalCompanies": regional_companies, "selected": len(selected), "created": created, "updated": updated,
                  "opportunitiesCreated": opportunities, "skippedByNameAndCity": skipped}, ensure_ascii=False), flush=True)
        except Exception as error:
            pg.rollback()
            if run_id:
                try:
                    with pg.cursor() as cursor:
                        cursor.execute("UPDATE radar_prospect_discovery_runs SET status='failed',error_message=%s,completed_at=now() WHERE id=%s", (str(error)[:2000], run_id))
                    pg.commit()
                except psycopg.Error:
                    pg.rollback()
            raise


if __name__ == "__main__":
    main()
