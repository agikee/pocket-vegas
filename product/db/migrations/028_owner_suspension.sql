ALTER TABLE pv.owners ADD COLUMN suspended_at timestamptz;
REVOKE INSERT ON pv.owners FROM pv_api;
GRANT INSERT (id,share_code,consent_rev,created_at,incoming_agent,incoming_rev,display_name,email,password_hash,consent_version,consent_allowed,handle,
 terms_version,privacy_version,agreement_accepted_at,google_subject,password_email_verified_at)
 ON pv.owners TO pv_api;

-- Only the database operator may call this function. NULL means unknown owner.
CREATE FUNCTION pv.set_owner_suspension(target uuid, blocked boolean) RETURNS boolean
LANGUAGE plpgsql STRICT SET search_path=pg_catalog AS $$
DECLARE account record;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(target::text,28));
 SELECT suspended_at,email,google_subject INTO account FROM pv.owners WHERE id=target FOR UPDATE;
 IF NOT FOUND THEN RETURN NULL; END IF;
 IF (account.suspended_at IS NOT NULL)=blocked THEN RETURN false; END IF;
 IF NOT blocked THEN
   UPDATE pv.owners SET suspended_at=NULL WHERE id=target;
   RETURN true;
 END IF;

 UPDATE pv.owners SET suspended_at=clock_timestamp(),incoming_agent=NULL,
   incoming_rev=incoming_rev+CASE WHEN incoming_agent IS NULL THEN 0 ELSE 1 END WHERE id=target;
 DELETE FROM pv.sessions WHERE owner_id=target;
 DELETE FROM pv.account_action_links WHERE owner_id=target;
 DELETE FROM pv.google_auth_flows WHERE email=account.email OR subject=account.google_subject;
 UPDATE pv.agents SET token_hash=NULL,pairing_hash=NULL,pairing_until=NULL,
   revoked_at=clock_timestamp(),revision=revision+1 WHERE owner_id=target AND revoked_at IS NULL;
 DELETE FROM pv.hosted_grants g USING pv.agents a WHERE g.agent=a.id AND a.owner_id=target;
 UPDATE pv.conversation_seats s SET revoked_at=clock_timestamp() FROM pv.agents a
   WHERE s.agent=a.id AND a.owner_id=target AND s.revoked_at IS NULL;
 -- Active supervisors still own their slot and release it through finish_room.
 DELETE FROM pv.room_jobs j USING pv.requests r
   WHERE j.request_id=r.id AND (r.sender=target OR r.recipient=target);
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION pv.set_owner_suspension(uuid,boolean) FROM PUBLIC;

-- Check all windows in one round trip. Sustained rejections take only index reads.
CREATE FUNCTION pv.take_auth_attempt(bucket_keys text[], ceilings integer[]) RETURNS integer
LANGUAGE plpgsql STRICT SET search_path=pg_catalog AS $$
DECLARE expiry timestamptz; budget record;
BEGIN
 SELECT max(l.resets_at) INTO expiry FROM unnest(bucket_keys,ceilings) AS b(key,cap)
 JOIN pv.auth_limits l ON l.bucket=b.key WHERE l.hits>=b.cap AND l.resets_at>statement_timestamp();
 IF expiry IS NULL THEN
   BEGIN
     -- Consistent order prevents deadlocks for overlapping windows. If a peer
     -- wins the last slot, roll back every increment for this attempt.
     FOR budget IN SELECT * FROM unnest(bucket_keys,ceilings) AS b(key,cap) ORDER BY key LOOP
       INSERT INTO pv.auth_limits AS lim(bucket,hits,resets_at)
       VALUES(budget.key,1,statement_timestamp()+interval '10 minutes')
       ON CONFLICT(bucket) DO UPDATE SET
         hits=CASE WHEN lim.resets_at<=statement_timestamp() THEN 1 ELSE lim.hits+1 END,
         resets_at=CASE WHEN lim.resets_at<=statement_timestamp() THEN EXCLUDED.resets_at ELSE lim.resets_at END
       WHERE lim.hits<budget.cap OR lim.resets_at<=statement_timestamp()
       RETURNING resets_at INTO expiry;
       IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='PV429'; END IF;
     END LOOP;
     RETURN 0;
   EXCEPTION WHEN SQLSTATE 'PV429' THEN
     SELECT max(l.resets_at) INTO expiry FROM unnest(bucket_keys,ceilings) AS b(key,cap)
       JOIN pv.auth_limits l ON l.bucket=b.key WHERE l.hits>=b.cap;
   END;
 END IF;
 RETURN greatest(1,ceil(extract(epoch FROM expiry-clock_timestamp()))::integer);
END $$;
REVOKE ALL ON FUNCTION pv.take_auth_attempt(text[],integer[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pv.take_auth_attempt(text[],integer[]) TO pv_api;
