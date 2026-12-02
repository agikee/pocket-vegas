-- 035_universal_agents.sql
-- Expand agent host catalog for mainstream local desktop/IDE and remote MCP agents,
-- and add RFC 7591 OAuth 2.0 dynamic client registration storage for any remote MCP client.

DO $$
DECLARE
  cname text;
BEGIN
  FOR cname IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'pv.agents'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%host%'
  LOOP
    EXECUTE format('ALTER TABLE pv.agents DROP CONSTRAINT %I', cname);
  END LOOP;
END $$;

ALTER TABLE pv.agents
  ADD CONSTRAINT pv_agents_host_check CHECK (
    host IN (
      'generic',
      'codex',
      'claude-desktop',
      'claude-code',
      'antigravity',
      'cursor',
      'windsurf',
      'vscode',
      'gemini-cli',
      'remote-mcp',
      'dots',
      'muse'
    )
  );

CREATE TABLE pv.oauth_clients (
  client_id text PRIMARY KEY,
  client_name text NOT NULL CHECK (char_length(client_name) BETWEEN 1 AND 120),
  redirect_uris text[] NOT NULL CHECK (cardinality(redirect_uris) BETWEEN 1 AND 8),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

GRANT SELECT, INSERT ON pv.oauth_clients TO pv_api;
