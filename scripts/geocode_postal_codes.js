import pg from 'pg';

const { Pool } = pg;
const API_BASE = 'https://www.cepaberto.com/api/v3';
const TOKEN = process.env.CEPABERTO_TOKEN;
const scope = process.argv.find((argument) => argument.startsWith('--scope='))?.split('=', 2)[1] || 'prospects';
const sourceTable = ({ prospects: 'prospects', customers: 'erp_customers' })[scope];
if (!sourceTable) throw new Error('Use --scope=prospects ou --scope=customers.');
if (!TOKEN) throw new Error('CEPABERTO_TOKEN nao foi configurado.');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL nao foi configurada.');

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3, connectionTimeoutMillis: 15_000 });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let nextRequestAt = 0;

async function requestCep(cep) {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const wait = Math.max(0, nextRequestAt - Date.now());
    if (wait) await sleep(wait);
    nextRequestAt = Date.now() + 1_050;
    const url = new URL(`${API_BASE.replace(/\/$/, '')}/cep`);
    url.searchParams.set('cep', cep);
    let response;
    try {
      response = await fetch(url, {
        headers: { Authorization: `Token token=${TOKEN}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      if (attempt === 4) throw error;
      await sleep(attempt * 2_000);
      continue;
    }
    const body = await response.text();
    const providerRateLimit = response.status === 403 && /rate limit exceeded/i.test(body);
    if (response.status === 429 || providerRateLimit || response.status >= 500) {
      if (attempt === 4) throw new Error(`CEP Aberto retornou HTTP ${response.status}.`);
      const retryAfter = Number(response.headers.get('retry-after'));
      await sleep(Math.max(Number.isFinite(retryAfter) ? retryAfter * 1_000 : 0, 1_500, attempt * 2_500));
      continue;
    }
    if (!response.ok) throw new Error(`CEP Aberto retornou HTTP ${response.status}.`);
    let data;
    try { data = JSON.parse(body); } catch { throw new Error('CEP Aberto retornou uma resposta JSON invalida.'); }
    if (!data || data.cep !== cep) return { status: 'not_found' };
    const latitude = Number(data.latitude);
    const longitude = Number(data.longitude);
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90
      || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      return { status: 'not_found' };
    }
    return {
      status: 'located', latitude, longitude,
      street: data.logradouro || null, neighborhood: data.bairro || null,
      city: data.cidade?.nome || null, state: data.estado?.sigla || null,
    };
  }
  throw new Error('Consulta CEP Aberto esgotou as tentativas.');
}

async function saveResult(cep, result) {
  await pool.query(`INSERT INTO postal_code_geocodes
    (postal_code,latitude,longitude,street,neighborhood,city,state,provider,result_status,attempted_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,'cepaberto',$8,now())
    ON CONFLICT (postal_code) DO UPDATE SET
      latitude=excluded.latitude,longitude=excluded.longitude,street=excluded.street,
      neighborhood=excluded.neighborhood,city=excluded.city,state=excluded.state,
      provider=excluded.provider,result_status=excluded.result_status,attempted_at=now()`,
  [cep, result.latitude ?? null, result.longitude ?? null, result.street ?? null,
    result.neighborhood ?? null, result.city ?? null, result.state ?? null, result.status]);
}

try {
  const pending = await pool.query(`SELECT DISTINCT CASE WHEN length(raw_cep)=7 THEN '0'||raw_cep ELSE raw_cep END AS postal_code FROM (
      SELECT regexp_replace(coalesce(postal_code,''),'\\D','','g') AS raw_cep FROM ${sourceTable}
    ) source
    WHERE raw_cep ~ $1
      AND NOT EXISTS (SELECT 1 FROM postal_code_geocodes cached
        WHERE cached.postal_code=CASE WHEN length(source.raw_cep)=7 THEN '0'||source.raw_cep ELSE source.raw_cep END
          AND (cached.result_status='located' OR cached.attempted_at > now()-interval '30 days'))
    ORDER BY postal_code`, [scope === 'customers' ? '^[0-9]{8}$' : '^[0-9]{7,8}$']);
  let located = 0;
  let notFound = 0;
  for (let index = 0; index < pending.rows.length; index += 1) {
    const { postal_code: cep } = pending.rows[index];
    const result = await requestCep(cep);
    await saveResult(cep, result);
    if (result.status === 'located') located += 1;
    else notFound += 1;
    const finished = index + 1;
    if (finished % 50 === 0 || finished === pending.rows.length) {
      console.log(JSON.stringify({ scope, processed: finished, total: pending.rows.length, located, notFound }));
    }
  }
  console.log(JSON.stringify({ complete: true, scope, processed: pending.rows.length, located, notFound }));
} finally {
  await pool.end();
}

