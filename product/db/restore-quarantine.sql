-- Executed inside the recovery operator’s transaction after checking the live evidence.
SELECT pv.assert_restore_isolated();
-- These temporary rows come only from the checked current primary in the operator session.
CREATE TEMP TABLE expected_receipts ON COMMIT DROP AS
 SELECT r.* FROM pv.receipts r JOIN pv.requests q ON q.id=r.id JOIN pv.friendships f ON f.id=q.friend
 JOIN pg_temp.current_owners a ON a.id=f.sender JOIN pg_temp.current_owners b ON b.id=f.recipient;
CREATE TEMP TABLE expected_owners ON COMMIT DROP AS
 SELECT c.* FROM pg_temp.current_owners c JOIN pv.owners o USING (id);
DO $$
DECLARE missing uuid;
BEGIN
 IF EXISTS (SELECT FROM pv.owners o JOIN pg_temp.expected_owners c USING (id)
            WHERE encode(sha256(convert_to(o.email,'UTF8')),'hex')<>c.email_digest)
 THEN RAISE EXCEPTION 'Account identity mismatch'; END IF;
 FOR missing IN SELECT id FROM pv.owners EXCEPT SELECT id FROM pg_temp.expected_owners LOOP
   -- Erasing a real owner also erases their private synthetic practice peer.
   IF EXISTS(SELECT FROM pv.owners WHERE id=missing) THEN PERFORM pv.erase_owner_records(missing); END IF;
 END LOOP;
END $$;
UPDATE pv.owners o SET password_hash=c.password_hash,google_subject=c.google_subject,
 password_email_verified_at=c.verified_at,suspended_at=c.suspended_at,handle=c.handle
 FROM pg_temp.expected_owners c WHERE o.id=c.id AND
 (o.password_hash,o.google_subject,o.password_email_verified_at,o.suspended_at,o.handle) IS DISTINCT FROM
 (c.password_hash,c.google_subject,c.verified_at,c.suspended_at,c.handle);
INSERT INTO pv.reserved_handles SELECT handle FROM pg_temp.current_handles ON CONFLICT DO NOTHING;
DELETE FROM pv.sessions;
DELETE FROM pv.signup_email_links;
DELETE FROM pv.account_action_links;
UPDATE pv.signup_invitations SET revoked_at=now() WHERE revoked_at IS NULL;
DELETE FROM pv.google_auth_flows;
DELETE FROM pv.hosted_grants;
DELETE FROM pv.oauth_clients;
UPDATE pv.conversation_seats SET revoked_at=now() WHERE revoked_at IS NULL;
UPDATE pv.agents SET revoked_at=coalesce(revoked_at,now()), token_hash=NULL, pairing_hash=NULL, pairing_until=NULL,revision=revision+1
  WHERE revoked_at IS NULL OR token_hash IS NOT NULL OR pairing_hash IS NOT NULL OR pairing_until IS NOT NULL;
DELETE FROM pv.meeting_keys;
UPDATE pv.grants SET invite=false,revision=revision+1,profile_fields='{}',profile_inherits_default=false,
  profile_revision=profile_revision+1,daily_limit=1
  WHERE invite OR cardinality(profile_fields)>0 OR profile_inherits_default OR daily_limit>1;
DELETE FROM pv.delegate_seats;
UPDATE pv.friendships SET state='declined',revision=revision+1 WHERE state='pending';
WITH changed AS (
  UPDATE pv.owners SET consent_allowed=false,consent_rev=consent_rev+1,incoming_agent=NULL,incoming_rev=incoming_rev+1
  WHERE consent_allowed OR incoming_agent IS NOT NULL RETURNING id,consent_rev,consent_version
) INSERT INTO pv.consent_events(owner_id,revision,version,allowed) SELECT id,consent_rev,consent_version,false FROM changed;
UPDATE pv.owners SET default_invite=false,default_profile_fields='{}',default_profile_revision=default_profile_revision+1
  WHERE default_invite OR cardinality(default_profile_fields)>0;
UPDATE pv.requests r SET status='withdrawn',revision=revision+1
 WHERE status IN ('approved','pending') AND NOT EXISTS (SELECT FROM pv.receipts t WHERE t.id=r.id);
UPDATE pv.meeting_routes SET envelope=NULL WHERE envelope IS NOT NULL;
UPDATE pv.shared_shortlists SET envelope=NULL WHERE envelope IS NOT NULL;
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
    UNION ALL SELECT FROM pv.oauth_clients
    UNION ALL SELECT FROM pv.google_auth_flows
    UNION ALL SELECT FROM pv.account_action_links
    UNION ALL SELECT FROM pv.signup_email_links
    UNION ALL SELECT FROM pv.signup_invitations WHERE revoked_at IS NULL
    UNION ALL SELECT FROM pv.agents WHERE revoked_at IS NULL OR token_hash IS NOT NULL OR pairing_hash IS NOT NULL OR pairing_until IS NOT NULL
    UNION ALL SELECT FROM pv.meeting_keys
    UNION ALL SELECT FROM pv.conversation_seats WHERE revoked_at IS NULL
    UNION ALL SELECT FROM pv.delegate_seats
    UNION ALL SELECT FROM pv.owners WHERE consent_allowed OR incoming_agent IS NOT NULL
      OR default_invite OR cardinality(default_profile_fields)>0
    UNION ALL SELECT FROM pv.grants WHERE invite OR cardinality(profile_fields)>0
      OR profile_inherits_default OR daily_limit>1
    UNION ALL SELECT FROM pv.friendships WHERE state='pending'
    UNION ALL SELECT FROM pv.requests r WHERE status IN ('approved','pending')
      AND NOT EXISTS (SELECT FROM pv.receipts t WHERE t.id=r.id)
    UNION ALL SELECT FROM pv.meeting_routes WHERE envelope IS NOT NULL
    UNION ALL SELECT FROM pv.shared_shortlists WHERE envelope IS NOT NULL
    UNION ALL SELECT FROM pv.answers
    UNION ALL SELECT FROM pv.decision_jobs
    UNION ALL SELECT FROM pv.room_jobs
    UNION ALL SELECT FROM pv.room_slots WHERE backend IS NOT NULL
    UNION ALL SELECT FROM pv.commands WHERE finished_at IS NULL
  ) THEN RAISE EXCEPTION 'Restored authority or queued work remains after quarantine'; END IF;
END $$;
DO $$
BEGIN
 IF EXISTS (SELECT FROM pv.owners o FULL JOIN pg_temp.expected_owners c USING (id)
   WHERE o.id IS NULL OR c.id IS NULL OR
   (o.password_hash,o.google_subject,o.password_email_verified_at,o.suspended_at,o.handle) IS DISTINCT FROM
   (c.password_hash,c.google_subject,c.verified_at,c.suspended_at,c.handle))
 OR EXISTS (SELECT handle FROM pg_temp.current_handles EXCEPT SELECT handle FROM pv.reserved_handles)
 OR EXISTS (TABLE pg_temp.expected_receipts EXCEPT TABLE pv.receipts)
 OR EXISTS (TABLE pv.receipts EXCEPT TABLE pg_temp.expected_receipts)
 THEN RAISE EXCEPTION 'Recovered account state or receipts differ from expected state'; END IF;
END $$;
