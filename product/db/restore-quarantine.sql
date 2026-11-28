-- Operator-only. Run on an offline recovered copy after applying migrations.
BEGIN;
DO $$
BEGIN
  IF current_database() !~ '^pv_restore_[0-9a-f]{32}$'
     OR EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid())
     OR EXISTS (SELECT FROM pg_roles WHERE (rolname IN ('pv_api','pv_room','pv_decision') OR
       (rolcanlogin AND NOT rolsuper AND (pg_has_role(oid,'pv_api','MEMBER') OR pg_has_role(oid,'pv_room','MEMBER')
         OR pg_has_role(oid,'pv_decision','MEMBER')))) AND has_database_privilege(oid,current_database(),'CONNECT'))
  THEN RAISE EXCEPTION 'Expected an isolated restore database with runtime connections disabled'; END IF;
END $$;
DELETE FROM pv.sessions;
DELETE FROM pv.signup_email_links;
DELETE FROM pv.account_action_links;
UPDATE pv.signup_invitations SET revoked_at=now() WHERE revoked_at IS NULL;
DELETE FROM pv.google_auth_flows;
DELETE FROM pv.hosted_grants;
UPDATE pv.conversation_seats SET revoked_at=now() WHERE revoked_at IS NULL;
UPDATE pv.agents SET revoked_at=now(), token_hash=NULL, pairing_hash=NULL, pairing_until=NULL,revision=revision+1
  WHERE revoked_at IS NULL;
UPDATE pv.grants SET invite=false,revision=revision+1 WHERE invite;
UPDATE pv.friendships SET state='declined',revision=revision+1 WHERE state='pending';
WITH changed AS (
  UPDATE pv.owners SET consent_allowed=false,consent_rev=consent_rev+1,incoming_agent=NULL,incoming_rev=incoming_rev+1
  WHERE consent_allowed OR incoming_agent IS NOT NULL RETURNING id,consent_rev,consent_version
) INSERT INTO pv.consent_events(owner_id,revision,version,allowed) SELECT id,consent_rev,consent_version,false FROM changed;
UPDATE pv.requests r SET status='withdrawn',revision=revision+1
 WHERE status IN ('approved','pending') AND NOT EXISTS (SELECT FROM pv.receipts t WHERE t.id=r.id);
UPDATE pv.meeting_routes SET envelope=NULL WHERE envelope IS NOT NULL;
DELETE FROM pv.answers;
DELETE FROM pv.decision_jobs;
DELETE FROM pv.room_jobs;
UPDATE pv.room_slots SET request_id=NULL,capability=NULL,friend=NULL,backend=NULL,connected_at=NULL WHERE backend IS NOT NULL;
UPDATE pv.commands SET finished_at=now(),outcome='unavailable' WHERE finished_at IS NULL;
-- Every recovery entry point must satisfy the same postconditions before reopening.
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pv.sessions
    UNION ALL SELECT FROM pv.hosted_grants
    UNION ALL SELECT FROM pv.google_auth_flows
    UNION ALL SELECT FROM pv.account_action_links
    UNION ALL SELECT FROM pv.signup_email_links
    UNION ALL SELECT FROM pv.signup_invitations WHERE revoked_at IS NULL
    UNION ALL SELECT FROM pv.agents WHERE revoked_at IS NULL
    UNION ALL SELECT FROM pv.conversation_seats WHERE revoked_at IS NULL
    UNION ALL SELECT FROM pv.owners WHERE consent_allowed OR incoming_agent IS NOT NULL
    UNION ALL SELECT FROM pv.grants WHERE invite
    UNION ALL SELECT FROM pv.friendships WHERE state='pending'
    UNION ALL SELECT FROM pv.requests r WHERE status IN ('approved','pending')
      AND NOT EXISTS (SELECT FROM pv.receipts t WHERE t.id=r.id)
    UNION ALL SELECT FROM pv.meeting_routes WHERE envelope IS NOT NULL
    UNION ALL SELECT FROM pv.answers
    UNION ALL SELECT FROM pv.decision_jobs
    UNION ALL SELECT FROM pv.room_jobs
    UNION ALL SELECT FROM pv.room_slots WHERE backend IS NOT NULL
    UNION ALL SELECT FROM pv.commands WHERE finished_at IS NULL
  ) THEN RAISE EXCEPTION 'Restored authority or queued work remains after quarantine'; END IF;
END $$;
COMMIT;
