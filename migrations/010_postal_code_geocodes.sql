CREATE TABLE IF NOT EXISTS postal_code_geocodes (
  postal_code text PRIMARY KEY CHECK (postal_code ~ '^[0-9]{8}$'),
  latitude numeric,
  longitude numeric,
  street text,
  neighborhood text,
  city text,
  state character(2),
  provider text NOT NULL DEFAULT 'cepaberto',
  result_status text NOT NULL CHECK (result_status IN ('located', 'not_found')),
  attempted_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((latitude IS NULL AND longitude IS NULL) OR (latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180))
);

CREATE INDEX IF NOT EXISTS postal_code_geocodes_state_city_idx
  ON postal_code_geocodes (state, city);

