ALTER TABLE prospects
  ADD COLUMN IF NOT EXISTS route_customer_id uuid REFERENCES erp_customers(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS prospects_route_customer_id_uq
  ON prospects(route_customer_id)
  WHERE route_customer_id IS NOT NULL;
