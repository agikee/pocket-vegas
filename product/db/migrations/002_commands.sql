CREATE TABLE pv.commands (
  id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES pv.owners, agent_id uuid NOT NULL REFERENCES pv.agents,
  fingerprint text NOT NULL, intent jsonb NOT NULL, created_at timestamptz DEFAULT now() NOT NULL,
  expires_at timestamptz DEFAULT (now()+interval '5 minutes') NOT NULL, finished_at timestamptz,
  outcome text CHECK(outcome IN ('done','denied','conflict','unavailable')),
  reference uuid
);
CREATE INDEX available_commands ON pv.commands(agent_id,created_at) WHERE finished_at IS NULL;
GRANT SELECT, INSERT ON pv.commands TO pv_api;
GRANT UPDATE(finished_at,outcome,reference) ON pv.commands TO pv_api;
