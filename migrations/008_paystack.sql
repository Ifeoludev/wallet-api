-- Paystack moves (test-mode) naira in and out of the wallet.
-- 'paystack' = money held for us at Paystack. 'withdrawal_hold' = money on its way to a bank.
ALTER TABLE accounts DROP CONSTRAINT accounts_type_check;
ALTER TABLE accounts ADD CONSTRAINT accounts_type_check
  CHECK (type IN ('user', 'cash', 'conversion', 'paystack', 'withdrawal_hold'));

INSERT INTO accounts (type, currency) VALUES
  ('paystack', 'NGN'),
  ('withdrawal_hold', 'NGN');

ALTER TABLE transfers DROP CONSTRAINT transfers_type_check;
ALTER TABLE transfers ADD CONSTRAINT transfers_type_check
  CHECK (type IN ('deposit', 'transfer', 'withdrawal', 'withdrawal_settlement', 'withdrawal_refund'));

-- One row per Paystack payment. The reference is shared with Paystack,
-- so this row is how a repeated webhook is recognised.
CREATE TABLE payments (
  reference      TEXT   PRIMARY KEY,
  kind           TEXT   NOT NULL CHECK (kind IN ('deposit', 'withdrawal')),
  account_id     BIGINT NOT NULL REFERENCES accounts (id),
  amount         BIGINT NOT NULL CHECK (amount > 0), -- kobo
  status         TEXT   NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'success', 'failed', 'reversed')),
  bank_code      TEXT,
  account_number TEXT,
  account_name   TEXT,
  -- Deposit: the transfer that credited the user. Withdrawal: the transfer that held the money.
  transfer_id    BIGINT REFERENCES transfers (id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (kind = 'deposit' OR (bank_code IS NOT NULL AND account_number IS NOT NULL AND account_name IS NOT NULL))
);

CREATE INDEX payments_account_id_idx ON payments (account_id);
