import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { cityKey, findMunicipality } from '../server/municipalities.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const inputPath = process.argv[2];
if (!inputPath) throw new Error('Uso: node scripts/import_prospects_workbook.js <json-preparado>');
const sourceFile = path.resolve(inputPath);
const sourceData = JSON.parse(fs.readFileSync(sourceFile, 'utf8'));
const sourceRows = sourceData.rows;
if (!Array.isArray(sourceRows)) throw new Error('JSON de entrada inválido.');
function digits(value) { return String(value ?? '').replace(/\D/g, ''); }
function text(value) { return String(value ?? '').trim(); }
function validCnpj(value) {
  if (!/^\d{14}$/.test(value) || /^([0-9])\1{13}$/.test(value)) return false;
  const digit = (base, weights) => {
    const sum = weights.reduce((total, weight, index) => total + Number(base[index]) * weight, 0);
    const remainder = sum % 11;
    return remainder < 2 ? 0 : 11 - remainder;
  };
  const first = digit(value.slice(0, 12), [5,4,3,2,9,8,7,6,5,4,3,2]);
  const second = digit(value.slice(0, 12) + first, [6,5,4,3,2,9,8,7,6,5,4,3,2]);
  return value.endsWith(`${first}${second}`);
}

const controlCnjs = new Set(sourceData.controlCnpjs || []);

const municipalitiesFile = path.join(root, 'data', 'municipios.json');
const municipalityData = JSON.parse(fs.readFileSync(municipalitiesFile, 'utf8').replace(/^\uFEFF/, ''));
const stateByUf = new Map([[11,'RO'],[12,'AC'],[13,'AM'],[14,'RR'],[15,'PA'],[16,'AP'],[17,'TO'],[21,'MA'],[22,'PI'],[23,'CE'],[24,'RN'],[25,'PB'],[26,'PE'],[27,'AL'],[28,'SE'],[29,'BA'],[31,'MG'],[32,'ES'],[33,'RJ'],[35,'SP'],[41,'PR'],[42,'SC'],[43,'RS'],[50,'MS'],[51,'MT'],[52,'GO'],[53,'DF']]);
const bySiafi = new Map();
for (const item of municipalityData) {
  const key = `${item.siafi_id}|${stateByUf.get(Number(item.codigo_uf))}`;
  bySiafi.set(key, { city: item.nome, state: stateByUf.get(Number(item.codigo_uf)), latitude: Number(item.latitude), longitude: Number(item.longitude), cityKey: cityKey(item.nome) });
}
function resolveMunicipality(rawCity, state) {
  const sourceCity = text(rawCity);
  const found = findMunicipality(sourceCity, state)
    || findMunicipality(sourceCity.replace(/^brasopolis$/i, 'Brazópolis'), state);
  if (found) return found;
  if (/^\d+$/.test(sourceCity)) return bySiafi.get(`${Number(sourceCity)}|${state}`) || null;
  return null;
}

const rows = [];
for (const record of sourceRows) {
  const rowNumber = Number(record.rowNumber);
  const companyName = String(record.companyName || '').trim();
  const cnpj = digits(record.cnpj).padStart(14, '0');
  const state = String(record.state || '').trim().toUpperCase();
  const postalCode = digits(record.postalCode);
  const municipality = resolveMunicipality(record.sourceCity || record.city, state);
  if (!companyName || !validCnpj(cnpj)) throw new Error(`Linha ${rowNumber}: razão social ou CNPJ inválido.`);
  if (!/^[A-Z]{2}$/.test(state) || !/^\d{8}$/.test(postalCode)) throw new Error(`Linha ${rowNumber}: UF ou CEP inválido.`);
  if (!municipality) throw new Error(`Linha ${rowNumber}: município não resolvido; a carga foi cancelada sem gravar dados.`);
  rows.push({
    rowNumber, companyName, cnpj,
    phone: String(record.phone || ''),
    email: String(record.email || ''),
    segment: String(record.segment || '').trim() || 'A classificar',
    scoreNote: String(record.scoreNote || ''),
    productsText: String(record.productsText || ''),
    address: String(record.address || '').trim() || null,
    city: municipality.city, state, postalCode,
    latitude: municipality.latitude, longitude: municipality.longitude,
    sourceCity: String(record.sourceCity || ''),
    inControlSheet: controlCnjs.has(cnpj),
    raw: record.raw || record,
  });
}
const unique = new Set(rows.map((row) => row.cnpj));
if (unique.size !== rows.length) throw new Error('Há CNPJs duplicados na aba de prospects; a carga foi cancelada.');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const client = await pool.connect();
try {
  const existing = await client.query('SELECT cnpj FROM erp_customers WHERE cnpj = ANY($1::text[]) UNION SELECT cnpj FROM prospects WHERE cnpj = ANY($1::text[])', [[...unique]]);
  const existingCnpjs = new Set(existing.rows.map((row) => row.cnpj));
  const candidates = rows.filter((row) => !row.inControlSheet && !existingCnpjs.has(row.cnpj));
  const skipped = rows.length - candidates.length;
  await client.query('BEGIN');
  const batchResult = await client.query(`INSERT INTO import_batches
    (source_type,file_name,sheet_name,status,total_rows,created_by,detected_fields)
    VALUES ('candidates',$1,'Prospecção Comercial','processing',$2,'workbook-import',$3::jsonb)
    RETURNING id`, [path.basename(sourceData.fileName || sourceFile), rows.length, JSON.stringify(sourceData.detectedFields || [])]);
  const batchId = batchResult.rows[0].id;
  let accepted = 0;
  for (const row of rows) {
    let status = 'accepted';
    let notes = ['Coordenadas aproximadas pelo centro do município; não representam o ponto exato do CEP.'];
    if (row.inControlSheet) { status = 'duplicate'; notes = ['CNPJ consta na aba Controle CNPJ Clientes.']; }
    else if (existingCnpjs.has(row.cnpj)) { status = 'duplicate'; notes = ['CNPJ já existe na carteira de clientes ou na tabela de prospects.']; }
    else {
      const products = row.productsText.split('|').map((item) => item.trim()).filter((item) => item && !/sem indica[cç][aã]o/i.test(item));
      const reasons = ['Importado da planilha comercial.', 'Pontuacao nao disponivel na fonte; aguarda qualificacao comercial.', 'Coordenadas aproximadas do centro do municipio; CEP preservado sem coordenadas exatas.'];
      const inserted = await client.query(`INSERT INTO prospects
        (cnpj,company_name,segment,city,state,postal_code,address,latitude,longitude,status,priority,score,confidence,product_families,score_reasons,source_name,source_batch_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'review','medium',0,0,$10::text[],$11::jsonb,$12,$13)
        ON CONFLICT (cnpj) WHERE cnpj IS NOT NULL DO NOTHING
        RETURNING id`, [row.cnpj,row.companyName,row.segment,row.city,row.state,row.postalCode,row.address,row.latitude,row.longitude,products,JSON.stringify(reasons),'Extração de CNPJ e CNAEs — centro municipal aproximado',batchId]);
      if (!inserted.rowCount) { status = 'duplicate'; notes = ['CNPJ foi incluído por outro processo durante a importação.']; }
      else accepted++;
    }
    await client.query(`INSERT INTO import_rows(batch_id,row_number,raw_data,normalized_data,validation_status,validation_notes)
      VALUES ($1,$2,$3::jsonb,$4::jsonb,$5,$6)`, [batchId,row.rowNumber,JSON.stringify(row.raw),JSON.stringify({cnpj:row.cnpj,companyName:row.companyName,city:row.city,state:row.state,postalCode:row.postalCode,sourceCity:row.sourceCity,phone:row.phone,email:row.email,products:row.productsText}),status,notes]);
  }
  await client.query(`UPDATE import_batches SET status='completed',accepted_rows=$2,rejected_rows=0,completed_at=now() WHERE id=$1`, [batchId,accepted]);
  await client.query('COMMIT');
  console.log(JSON.stringify({batchId,total:rows.length,accepted,duplicates:rows.length-accepted,municipalities:new Set(candidates.map((row)=>`${row.city}|${row.state}`)).size,coordinatePrecision:'centro municipal aproximado',sourceRowsWithControlMatch:rows.filter((row)=>row.inControlSheet).length}));
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  client.release();
  await pool.end();
}
