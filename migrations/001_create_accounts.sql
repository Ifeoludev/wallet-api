-- 'user' = customer wallet, 'cash' = system account that deposits come from.
CREATE TABLE accounts (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type       TEXT   NOT NULL DEFAULT 'user' CHECK (type IN ('user', 'cash')),
  currency   TEXT   NOT NULL CHECK (currency IN ('NGN', 'USD')),
  balance    BIGINT NOT NULL DEFAULT 0, -- kobo/cents; cached sum of ledger entries
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One system account of each type per currency.
CREATE UNIQUE INDEX accounts_one_system_account_per_currency
  ON accounts (type, currency)
  WHERE type <> 'user';
