-- Append-only. A credit adds to the balance, a debit subtracts.
CREATE TABLE ledger_entries (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transfer_id BIGINT NOT NULL REFERENCES transfers (id),
  account_id  BIGINT NOT NULL REFERENCES accounts (id),
  amount      BIGINT NOT NULL CHECK (amount > 0),
  direction   TEXT   NOT NULL CHECK (direction IN ('debit', 'credit')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ledger_entries_account_id_idx  ON ledger_entries (account_id);
CREATE INDEX ledger_entries_transfer_id_idx ON ledger_entries (transfer_id);
