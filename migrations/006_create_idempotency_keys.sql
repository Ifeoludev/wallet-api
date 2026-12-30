-- Saves each key's request hash and reply, so a retry gets the same reply.
CREATE TABLE idempotency_keys (
  key           TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 255),
  request_hash  TEXT NOT NULL,
  -- 'started' only exists inside its own transaction.
  status        TEXT NOT NULL DEFAULT 'started'
                CHECK (status IN ('started', 'succeeded', 'failed')),
  response_code INT,
  response_body JSON, -- JSON, not JSONB, keeps key order so replays are identical
  transfer_id   BIGINT REFERENCES transfers (id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (status = 'started' OR (response_code IS NOT NULL AND response_body IS NOT NULL))
);
