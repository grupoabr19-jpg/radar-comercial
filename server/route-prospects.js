const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function routeError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

export async function ensureRouteCustomerProspect(client, customerId) {
  if (!UUID_PATTERN.test(String(customerId || ''))) {
    throw routeError('Identificador de cliente inválido para a rota.', 400);
  }

  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`route-customer:${customerId}`]);
  const customerResult = await client.query(`SELECT customer.id,customer.cnpj,customer.company_name,
      customer.trade_name,customer.segment,customer.city,customer.state,customer.address,
      customer.macro_segment_id,customer.micro_segment_id,
      (SELECT municipality.latitude FROM municipalities municipality
        WHERE lower(btrim(municipality.city))=lower(btrim(customer.city))
          AND municipality.state=customer.state LIMIT 1) AS latitude,
      (SELECT municipality.longitude FROM municipalities municipality
        WHERE lower(btrim(municipality.city))=lower(btrim(customer.city))
          AND municipality.state=customer.state LIMIT 1) AS longitude
    FROM erp_customers customer
    WHERE customer.id=$1
    FOR SHARE OF customer`, [customerId]);
  if (!customerResult.rowCount) {
    throw routeError('O cliente selecionado não existe mais na base do ERP.', 404);
  }
  const customer = customerResult.rows[0];
  const linkedResult = await client.query(
    'SELECT id FROM prospects WHERE route_customer_id=$1 FOR UPDATE',
    [customer.id],
  );
  if (linkedResult.rowCount) {
    return { id: linkedResult.rows[0].id, customer };
  }

  const cnpj = String(customer.cnpj || '').replace(/\D/g, '');
  const normalizedCnpj = cnpj.length === 14 ? cnpj : null;
  if (normalizedCnpj) {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`route-customer-cnpj:${normalizedCnpj}`]);
    const matches = await client.query(`SELECT id,route_customer_id FROM prospects
      WHERE regexp_replace(cnpj,'\\D','','g')=$1
      FOR UPDATE`, [normalizedCnpj]);
    if (matches.rowCount > 1) {
      throw routeError('Há mais de um prospect com o CNPJ deste cliente; revise os cadastros antes de criar a rota.', 409);
    }
    if (matches.rowCount) {
      const existing = matches.rows[0];
      if (existing.route_customer_id && existing.route_customer_id !== customer.id) {
        throw routeError('O CNPJ deste cliente já está vinculado a outro cliente convertido em prospect.', 409);
      }
      if (!existing.route_customer_id) {
        await client.query(
          'UPDATE prospects SET route_customer_id=$1,updated_at=now() WHERE id=$2',
          [customer.id, existing.id],
        );
      }
      return { id: existing.id, customer };
    }
  }

  const inserted = await client.query(`INSERT INTO prospects
      (route_customer_id,cnpj,company_name,trade_name,segment,city,state,address,latitude,longitude,
       macro_segment_id,micro_segment_id,status,source_name)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'new','Cliente ERP incluído em rota')
    RETURNING id`, [
    customer.id, normalizedCnpj, customer.company_name, customer.trade_name, customer.segment,
    customer.city, customer.state, customer.address, customer.latitude, customer.longitude,
    customer.macro_segment_id, customer.micro_segment_id,
  ]);
  if (!inserted.rowCount) {
    throw new Error('Não foi possível criar o prospect vinculado ao cliente da rota.');
  }
  return { id: inserted.rows[0].id, customer };
}
