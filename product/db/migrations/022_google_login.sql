ALTER TABLE pv.owners ADD COLUMN google_subject text UNIQUE;
ALTER TABLE pv.owners ALTER COLUMN password_hash DROP NOT NULL;
ALTER TABLE pv.owners ADD CONSTRAINT owner_has_login CHECK (password_hash IS NOT NULL OR google_subject IS NOT NULL);
GRANT UPDATE(google_subject) ON pv.owners TO pv_api;

-- One short-lived browser-bound record for the redirect or the subsequent signup.
CREATE TABLE pv.google_auth_flows (
  digest text PRIMARY KEY,
  entry text NOT NULL CHECK (entry IN ('signup','login')),
  destination text NOT NULL CHECK (destination IN ('desk','agents/link/dots')),
  subject text,
  email text,
  display_name text,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '10 minutes'),
  CHECK ((subject IS NULL) = (email IS NULL))
);
CREATE INDEX google_auth_flow_expiry ON pv.google_auth_flows(expires_at);
GRANT SELECT, INSERT, DELETE ON pv.google_auth_flows TO pv_api;
