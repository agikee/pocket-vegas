REVOKE ALL ON SCHEMA pv FROM PUBLIC;
GRANT USAGE ON SCHEMA pv TO pv_api, pv_decision, pv_room;
CREATE TABLE pv.owners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  display_name text NOT NULL,
  email text UNIQUE NOT NULL,
  password_hash text NOT NULL,
  share_code uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
  consent_version text NOT NULL,
  consent_allowed boolean NOT NULL,
  consent_rev integer NOT NULL DEFAULT 1 CHECK(consent_rev > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE pv.consent_events (
  owner_id uuid NOT NULL REFERENCES pv.owners,
  revision integer NOT NULL,
  version text NOT NULL,
  allowed boolean NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(owner_id,revision)
);
CREATE TABLE pv.sessions (
  digest text PRIMARY KEY, owner_id uuid NOT NULL REFERENCES pv.owners,
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_expiry ON pv.sessions(expires_at);
CREATE TABLE pv.auth_limits (
  bucket text PRIMARY KEY, hits integer NOT NULL, resets_at timestamptz NOT NULL
);
CREATE TABLE pv.friendships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sender uuid NOT NULL REFERENCES pv.owners, recipient uuid NOT NULL REFERENCES pv.owners,
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','accepted','declined')),
  revision integer NOT NULL DEFAULT 1, CHECK(sender<>recipient)
);
CREATE UNIQUE INDEX friendship_pair ON pv.friendships(least(sender,recipient),greatest(sender,recipient));
CREATE INDEX friend_recipient ON pv.friendships(recipient);
CREATE INDEX friend_sender ON pv.friendships(sender);
CREATE TABLE pv.grants (
  friendship uuid NOT NULL REFERENCES pv.friendships, owner_id uuid NOT NULL REFERENCES pv.owners,
  invite boolean NOT NULL DEFAULT false, availability boolean NOT NULL DEFAULT false, titles boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 1, PRIMARY KEY(friendship,owner_id)
);
CREATE TABLE pv.agents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES pv.owners,
  name text NOT NULL, scopes text[] NOT NULL,
  access_friend uuid REFERENCES pv.friendships, access_fields text[] NOT NULL DEFAULT '{}',
  revision integer NOT NULL DEFAULT 1, pairing_hash text UNIQUE, pairing_until timestamptz,
  token_hash text UNIQUE, linked_at timestamptz, revoked_at timestamptz
);
CREATE INDEX agents_owner ON pv.agents(owner_id);
GRANT SELECT, INSERT ON pv.owners, pv.consent_events TO pv_api;
GRANT UPDATE(consent_version,consent_allowed,consent_rev) ON pv.owners TO pv_api;
GRANT SELECT, INSERT, DELETE ON pv.sessions TO pv_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON pv.auth_limits TO pv_api;
GRANT SELECT, INSERT, UPDATE ON pv.friendships, pv.grants, pv.agents TO pv_api;
