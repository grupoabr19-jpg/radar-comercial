import json
import re
import sys
import unicodedata
from pathlib import Path

from openpyxl import load_workbook


def normalize(value):
    value = unicodedata.normalize("NFD", str(value or ""))
    return "".join(char for char in value if unicodedata.category(char) != "Mn").lower().strip()


def text(value):
    return str(value).strip() if value is not None else ""


def digits(value):
    return re.sub(r"\D", "", text(value))


def prepare(source_path, output_path):
    workbook = load_workbook(source_path, read_only=True, data_only=True)
    if "Prospecção Comercial" not in workbook.sheetnames or "Controle CNPJ Clientes" not in workbook.sheetnames:
        raise ValueError("A planilha precisa conter as abas Prospecção Comercial e Controle CNPJ Clientes.")

    sheet = workbook["Prospecção Comercial"]
    headers = [normalize(value) for value in next(sheet.iter_rows(min_row=3, max_row=3, values_only=True))]
    indexes = {name: index for index, name in enumerate(headers)}
    required = ["razao social", "cnpj", "segmento", "produtos provaveis", "endereco cadastral", "cidade", "uf", "cep"]
    absent = [name for name in required if name not in indexes]
    if absent:
        raise ValueError(f"Colunas ausentes: {', '.join(absent)}")

    records = []
    for row_number, values in enumerate(sheet.iter_rows(min_row=4, values_only=True), 4):
        if not any(value is not None and text(value) for value in values):
            continue
        raw = {header: values[index] if index < len(values) else None for index, header in enumerate(headers)}
        get = lambda key: raw.get(normalize(key))
        records.append({
            "rowNumber": row_number,
            "companyName": text(get("Razão social")),
            "cnpj": digits(get("CNPJ")).zfill(14),
            "phone": text(get("Telefone")),
            "email": text(get("E-mail")),
            "segment": text(get("Segmento")),
            "scoreNote": text(get("Score potencial de consumo")),
            "productsText": text(get("Produtos prováveis")),
            "address": text(get("Endereço cadastral")),
            "city": text(get("Cidade")),
            "sourceCity": text(get("Cidade")),
            "state": text(get("UF")).upper(),
            "postalCode": digits(get("CEP")),
            "raw": raw,
        })

    control_cnjs = set()
    control = workbook["Controle CNPJ Clientes"]
    for values in control.iter_rows(min_row=2, values_only=True):
        cnpj = digits(values[0] if values else None).zfill(14)
        if cnpj.strip("0"):
            control_cnjs.add(cnpj)

    output = {
        "fileName": Path(source_path).name,
        "sheetName": sheet.title,
        "detectedFields": headers,
        "controlCnpjs": sorted(control_cnjs),
        "rows": records,
    }
    Path(output_path).write_text(json.dumps(output, ensure_ascii=False), encoding="utf-8")
    print(json.dumps({"rows": len(records), "controlCnpjs": len(control_cnjs), "output": str(output_path)}, ensure_ascii=False))


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("Uso: python prepare_prospects_workbook.py <arquivo.xlsx> <saida.json>")
    prepare(sys.argv[1], sys.argv[2])
