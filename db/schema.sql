-- Source of truth. Agent nodes cache these rows; the runtime validates against them at commit.
CREATE TABLE IF NOT EXISTS state (
  key        text PRIMARY KEY,
  version    integer NOT NULL,
  hash       text NOT NULL,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS decisions (
  run_id         uuid PRIMARY KEY,
  transaction_id text NOT NULL,
  outcome        text NOT NULL CHECK (outcome IN ('approved', 'rejected', 'review')),
  read_set       jsonb NOT NULL,
  replays        integer NOT NULL,
  validated      boolean NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
