-- One money movement; groups its ledger entries.
CREATE TABLE transfers (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type       TEXT   NOT NULL CHECK (type IN ('deposit', 'transfer')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
