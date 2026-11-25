BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pv_intake') THEN CREATE ROLE pv_intake NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pv_terra') THEN CREATE ROLE pv_terra NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pv_worker') THEN CREATE ROLE pv_worker NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pv_reader') THEN CREATE ROLE pv_reader NOLOGIN; END IF;
END
$$;

CREATE SCHEMA IF NOT EXISTS pocketvegas;
REVOKE ALL ON SCHEMA pocketvegas FROM PUBLIC;
GRANT USAGE ON SCHEMA pocketvegas TO pv_intake, pv_worker, pv_reader, pv_terra;

CREATE TABLE IF NOT EXISTS pocketvegas.accounts (
  actor text PRIMARY KEY,
  person text NOT NULL,
  handle uuid NOT NULL UNIQUE,
  disabled_at timestamptz
);
CREATE TABLE IF NOT EXISTS pocketvegas.openai_consents (
  person text PRIMARY KEY,
  version text NOT NULL,
  grant_id uuid NOT NULL UNIQUE,
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz
);
GRANT SELECT, INSERT, UPDATE ON pocketvegas.openai_consents TO pv_intake;
CREATE TABLE IF NOT EXISTS pocketvegas.friend_accounts (
  person text PRIMARY KEY,
  code uuid NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS pocketvegas.friendships (
  first_id uuid REFERENCES pocketvegas.friend_accounts(code),
  second_id uuid REFERENCES pocketvegas.friend_accounts(code),
  state jsonb NOT NULL,
  PRIMARY KEY (first_id, second_id),
  CHECK (first_id < second_id)
);
-- Apply the same rules to existing installations and newly created databases.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'pocketvegas.friendships'::regclass
                 AND conname = 'valid_friend_state') THEN
    ALTER TABLE pocketvegas.friendships ADD CONSTRAINT valid_friend_state CHECK ((
      jsonb_typeof(state) = 'object'
      AND state ?& ARRAY['requester','accepted','firstShares','secondShares']
      AND state - ARRAY['requester','accepted','firstShares','secondShares'] = '{}'::jsonb
      AND state->>'requester' IN (first_id::text, second_id::text)
      AND jsonb_typeof(state->'accepted') = 'boolean'
      AND state->>'firstShares' IN ('private','busy','titles')
      AND state->>'secondShares' IN ('private','busy','titles')
      AND (state->'accepted' = 'true'::jsonb
           OR (state->>'firstShares' = 'private' AND state->>'secondShares' = 'private'))
    ) IS TRUE) NOT VALID;
  END IF;
END
$$;
ALTER TABLE pocketvegas.friendships VALIDATE CONSTRAINT valid_friend_state;
CREATE INDEX IF NOT EXISTS friends_by_second ON pocketvegas.friendships(second_id);
GRANT SELECT, INSERT ON pocketvegas.friend_accounts TO pv_intake;
GRANT SELECT, INSERT, UPDATE, DELETE ON pocketvegas.friendships TO pv_intake;

CREATE TABLE IF NOT EXISTS pocketvegas.contacts (
  recipient text REFERENCES pocketvegas.accounts(actor),
  sender_handle uuid NOT NULL,
  PRIMARY KEY (recipient, sender_handle)
);
CREATE TABLE IF NOT EXISTS pocketvegas.rounds (
  id uuid PRIMARY KEY,
  requester text NOT NULL REFERENCES pocketvegas.accounts(actor),
  recipient_handle uuid NOT NULL,
  canonical text NOT NULL,
  digest text NOT NULL,
  cutoff timestamptz NOT NULL,
  release_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  admitted boolean NOT NULL DEFAULT false,
  resolved_at timestamptz,
  CHECK (cutoff < release_at AND release_at < expires_at)
);
CREATE INDEX IF NOT EXISTS pending_rounds ON pocketvegas.rounds(cutoff) WHERE admitted AND resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS expiring_rounds ON pocketvegas.rounds(expires_at);

CREATE TABLE IF NOT EXISTS pocketvegas.seats (
  round_id uuid REFERENCES pocketvegas.rounds(id) ON DELETE CASCADE,
  actor text REFERENCES pocketvegas.accounts(actor),
  approved boolean NOT NULL,
  withdrawn_at timestamptz,
  PRIMARY KEY (round_id, actor)
);
CREATE INDEX IF NOT EXISTS seats_by_actor ON pocketvegas.seats(actor);
CREATE TABLE IF NOT EXISTS pocketvegas.facts (
  round_id uuid,
  actor text,
  submission_id uuid NOT NULL,
  payload jsonb NOT NULL,
  valid_through timestamptz NOT NULL,
  PRIMARY KEY (round_id, actor),
  FOREIGN KEY (round_id, actor) REFERENCES pocketvegas.seats(round_id, actor) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS pocketvegas.submissions (
  round_id uuid,
  actor text,
  id uuid,
  digest text NOT NULL,
  PRIMARY KEY (round_id, actor, id),
  FOREIGN KEY (round_id, actor) REFERENCES pocketvegas.seats(round_id, actor) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS pocketvegas.receipts (
  round_id uuid PRIMARY KEY REFERENCES pocketvegas.rounds(id) ON DELETE CASCADE,
  answer text NOT NULL
);

-- Claims contain identifiers only. Keeping a claim until round expiry prevents replay after a crash.
CREATE TABLE IF NOT EXISTS pocketvegas.terra_claims (
  round_id uuid PRIMARY KEY REFERENCES pocketvegas.rounds(id) ON DELETE CASCADE,
  token uuid NOT NULL,
  grants uuid[] NOT NULL,
  snapshots uuid[] NOT NULL
);
CREATE OR REPLACE VIEW pocketvegas.terra_eligible_seats AS
  SELECT r.id, r.requester, r.cutoff, r.canonical, a.actor, a.person, c.version, c.grant_id, f.submission_id, f.payload
  FROM pocketvegas.rounds r
  JOIN pocketvegas.seats s ON s.round_id = r.id
  JOIN pocketvegas.accounts a ON a.actor = s.actor
  JOIN pocketvegas.openai_consents c ON c.person = a.person
  JOIN pocketvegas.facts f ON f.round_id = r.id AND f.actor = s.actor
  WHERE r.admitted AND r.resolved_at IS NULL AND r.cutoff > statement_timestamp()
    AND r.canonical::jsonb->>'processing' = 'openai'
    AND s.approved AND s.withdrawn_at IS NULL AND a.disabled_at IS NULL
    AND c.revoked_at IS NULL AND f.valid_through >= r.cutoff;

CREATE OR REPLACE VIEW pocketvegas.terra_eligible_rooms AS
  SELECT a.id, a.cutoff, a.canonical, a.version, ARRAY[a.grant_id,b.grant_id] AS grants,
    ARRAY[a.submission_id,b.submission_id] AS snapshots, a.payload AS requester_facts, b.payload AS recipient_facts
  FROM pocketvegas.terra_eligible_seats a JOIN pocketvegas.terra_eligible_seats b USING (id, version)
  WHERE a.actor = a.requester AND b.actor <> a.actor AND b.person <> a.person;

CREATE OR REPLACE FUNCTION pocketvegas.claim_terra_room(policy text, claim uuid)
RETURNS uuid LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  INSERT INTO pocketvegas.terra_claims(round_id, token, grants, snapshots)
    SELECT e.id, claim, e.grants, e.snapshots FROM pocketvegas.terra_eligible_rooms e
    WHERE e.version = policy AND NOT EXISTS (SELECT FROM pocketvegas.terra_claims c WHERE c.round_id = e.id)
    ORDER BY e.cutoff, e.id LIMIT 1
  ON CONFLICT DO NOTHING RETURNING round_id;
$$;

CREATE OR REPLACE FUNCTION pocketvegas.terra_room_input(room uuid, claim uuid, policy text)
RETURNS TABLE(cutoff timestamptz, candidates jsonb, requester_facts jsonb, recipient_facts jsonb)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT e.cutoff, (e.canonical::jsonb)->'decision'->'candidates', e.requester_facts, e.recipient_facts
  FROM pocketvegas.terra_eligible_rooms e
  JOIN pocketvegas.terra_claims j ON j.round_id = e.id AND j.grants = e.grants AND j.snapshots = e.snapshots
  JOIN pocketvegas.openai_consents a ON a.grant_id = j.grants[1] AND a.revoked_at IS NULL
  JOIN pocketvegas.openai_consents b ON b.grant_id = j.grants[2] AND b.revoked_at IS NULL
  WHERE e.id = room AND j.token = claim AND e.version = policy
  FOR SHARE OF a, b;
$$;
REVOKE ALL ON FUNCTION pocketvegas.claim_terra_room(text,uuid), pocketvegas.terra_room_input(uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pocketvegas.claim_terra_room(text,uuid), pocketvegas.terra_room_input(uuid,uuid,text) TO pv_terra;

-- The signer is checked by the HTTP reader. The reader database role can
-- request this projection but has no access to the terms or fact tables.
CREATE OR REPLACE FUNCTION pocketvegas.read_receipt(request_id uuid, caller text)
RETURNS TABLE (state text, answer text)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = pg_catalog
AS $$
  SELECT CASE
    WHEN r.release_at > statement_timestamp() THEN 'pending'
    WHEN NOT r.admitted THEN 'approval_expired'
    WHEN receipt.answer IS NULL THEN 'unavailable'
    ELSE 'released' END,
    CASE WHEN r.release_at <= statement_timestamp() AND r.admitted THEN receipt.answer END
  FROM pocketvegas.rounds r
  JOIN pocketvegas.seats s ON s.round_id = r.id
  JOIN pocketvegas.accounts a ON a.actor = s.actor
  LEFT JOIN pocketvegas.receipts receipt ON receipt.round_id = r.id
  WHERE r.id = request_id AND s.actor = caller AND s.approved
    AND s.withdrawn_at IS NULL AND a.disabled_at IS NULL
    AND r.expires_at > statement_timestamp();
$$;

REVOKE ALL ON FUNCTION pocketvegas.read_receipt(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pocketvegas.read_receipt(uuid, text) TO pv_reader;

GRANT SELECT, INSERT ON pocketvegas.accounts, pocketvegas.rounds, pocketvegas.seats, pocketvegas.submissions TO pv_intake;
GRANT UPDATE (disabled_at) ON pocketvegas.accounts TO pv_intake;
GRANT UPDATE (admitted) ON pocketvegas.rounds TO pv_intake;
GRANT UPDATE (approved, withdrawn_at) ON pocketvegas.seats TO pv_intake;
GRANT SELECT, INSERT, DELETE ON pocketvegas.contacts TO pv_intake;
GRANT SELECT, INSERT, UPDATE, DELETE ON pocketvegas.facts TO pv_intake;

GRANT SELECT, DELETE ON pocketvegas.rounds, pocketvegas.facts TO pv_worker;
GRANT UPDATE (resolved_at) ON pocketvegas.rounds TO pv_worker;
GRANT SELECT ON pocketvegas.seats, pocketvegas.accounts TO pv_worker;
GRANT DELETE ON pocketvegas.submissions TO pv_worker;
GRANT SELECT (round_id) ON pocketvegas.submissions TO pv_worker;
GRANT INSERT ON pocketvegas.receipts TO pv_worker;

COMMIT;
