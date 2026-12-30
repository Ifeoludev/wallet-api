-- Backstop in case a code path forgets to lock. System accounts may go negative.
ALTER TABLE accounts
  ADD CONSTRAINT user_balance_never_negative
  CHECK (type <> 'user' OR balance >= 0);
