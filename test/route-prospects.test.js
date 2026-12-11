import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureRouteCustomerProspect } from '../server/route-prospects.js';

const customerId = '93b87e77-08c5-4f4a-9b67-a7435d99e1c4';
const prospectId = '9b0f3ae4-2cb3-4f52-8b05-4d94cc7ca27c';
const customer = {
  id: customerId,
  cnpj: '12.345.678/0001-90',
  company_name: 'Cliente ERP Ltda.',
  trade_name: 'Cliente',
  segment: 'Indústria',
  city: 'Campinas',
  state: 'SP',
  address: 'Rua A, 10',
  latitude: -22.9,
  longitude: -47.06,
  macro_segment_id: 1,
  micro_segment_id: 2,
};

function createClient({ linked = null, cnpjMatch = null } = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (sql.includes('FROM erp_customers customer')) return { rowCount: 1, rows: [customer] };
      if (sql.includes('WHERE route_customer_id=$1')) {
        return { rowCount: linked ? 1 : 0, rows: linked ? [{ id: linked }] : [] };
      }
      if (sql.includes("regexp_replace(cnpj")) {
        return { rowCount: cnpjMatch ? 1 : 0, rows: cnpjMatch ? [cnpjMatch] : [] };
      }
      if (sql.includes('INSERT INTO prospects')) return { rowCount: 1, rows: [{ id: prospectId }] };
      if (sql.includes('UPDATE prospects SET route_customer_id')) return { rowCount: 1, rows: [] };
      return { rowCount: 1, rows: [] };
    },
  };
}

test('creates a visit-capable prospect using the ERP customer data', async () => {
  const client = createClient();
  const result = await ensureRouteCustomerProspect(client, customerId);

  assert.equal(result.id, prospectId);
  assert.equal(result.customer.company_name, customer.company_name);
  const insert = client.calls.find((call) => call.sql.includes('INSERT INTO prospects'));
  assert.ok(insert);
  assert.deepEqual(insert.values.slice(0, 4), [
    customerId,
    '12345678000190',
    customer.company_name,
    customer.trade_name,
  ]);
});

test('reuses an existing prospect with the same CNPJ and links the ERP customer', async () => {
  const client = createClient({ cnpjMatch: { id: prospectId, route_customer_id: null } });
  const result = await ensureRouteCustomerProspect(client, customerId);

  assert.equal(result.id, prospectId);
  assert.ok(client.calls.some((call) => call.sql.includes('UPDATE prospects SET route_customer_id')));
  assert.ok(!client.calls.some((call) => call.sql.includes('INSERT INTO prospects')));
});

test('reuses the prospect already linked to the ERP customer', async () => {
  const client = createClient({ linked: prospectId });
  const result = await ensureRouteCustomerProspect(client, customerId);

  assert.equal(result.id, prospectId);
  assert.ok(!client.calls.some((call) => call.sql.includes('INSERT INTO prospects')));
});

test('rejects invalid customer identifiers before querying the database', async () => {
  const client = createClient();
  await assert.rejects(ensureRouteCustomerProspect(client, 'not-a-uuid'), {
    message: 'Identificador de cliente inválido para a rota.',
    status: 400,
  });
  assert.equal(client.calls.length, 0);
});
