-- Conversions pass through one conversion account per currency,
-- so each currency balances on its own.
ALTER TABLE accounts DROP CONSTRAINT accounts_type_check;
ALTER TABLE accounts ADD CONSTRAINT accounts_type_check
  CHECK (type IN ('user', 'cash', 'conversion'));

INSERT INTO accounts (type, currency) VALUES
  ('conversion', 'NGN'),
  ('conversion', 'USD');

-- received = sent * numerator / denominator, rounded down (₦1,600 = $1).
CREATE TABLE exchange_rates (
  from_currency    TEXT   NOT NULL CHECK (from_currency IN ('NGN', 'USD')),
  to_currency      TEXT   NOT NULL CHECK (to_currency   IN ('NGN', 'USD')),
  rate_numerator   BIGINT NOT NULL CHECK (rate_numerator   > 0),
  rate_denominator BIGINT NOT NULL CHECK (rate_denominator > 0),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (from_currency, to_currency),
  CHECK (from_currency <> to_currency)
);

INSERT INTO exchange_rates (from_currency, to_currency, rate_numerator, rate_denominator) VALUES
  ('NGN', 'USD', 1, 1600),
  ('USD', 'NGN', 1600, 1);

-- The rate a transfer used, so history survives rate changes. NULL = same currency.
ALTER TABLE transfers
  ADD COLUMN rate_numerator   BIGINT CHECK (rate_numerator   > 0),
  ADD COLUMN rate_denominator BIGINT CHECK (rate_denominator > 0),
  ADD CONSTRAINT transfers_rate_both_or_neither
    CHECK ((rate_numerator IS NULL) = (rate_denominator IS NULL));
