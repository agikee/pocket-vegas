ALTER TABLE pv.agents ADD COLUMN host text NOT NULL DEFAULT 'generic'
 CHECK(host IN ('generic','codex','claude-desktop','claude-code','antigravity','dots','muse'));
CREATE TABLE pv.agent_checks(
 agent uuid PRIMARY KEY REFERENCES pv.agents(id) ON DELETE CASCADE,
 verified_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE pv.hosted_grants(
 agent uuid PRIMARY KEY REFERENCES pv.agents(id) ON DELETE CASCADE,
 client_id text NOT NULL, resource text NOT NULL, redirect_uri text,
 code_hash text UNIQUE, challenge text, code_until timestamptz,
 access_hash text UNIQUE, access_until timestamptz,
 refresh_hash text UNIQUE, refresh_until timestamptz
);
GRANT SELECT,INSERT,DELETE ON pv.agent_checks TO pv_api;
GRANT SELECT,INSERT,UPDATE,DELETE ON pv.hosted_grants TO pv_api;
