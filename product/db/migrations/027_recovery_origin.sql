-- A logical dump carries this identifier. Migrating an unidentified restore must
-- never give it the identity of the current installation.
CREATE TABLE pv.recovery_origin (
 singleton boolean PRIMARY KEY CHECK (singleton),
 lineage uuid NOT NULL DEFAULT gen_random_uuid(),
 source_database oid NOT NULL,
 source_cluster text
);
-- Managed database roles may lack control-file access. Ordinary app migrations
-- still succeed there, but this same-cluster recovery method cannot verify such an origin.
DO $$
DECLARE cluster_id text;
BEGIN
 IF current_database() ~ '^pv_restore_[0-9a-f]{32}$' THEN RETURN; END IF;
 IF has_function_privilege('pg_control_system()','EXECUTE') THEN
   SELECT system_identifier::text INTO cluster_id FROM pg_control_system();
 END IF;
 INSERT INTO pv.recovery_origin(singleton,source_database,source_cluster)
 SELECT true,oid,cluster_id FROM pg_database WHERE datname=current_database();
END $$;

-- Both confirmed erasure and offline recovery must remove the same records.
-- Only the administrator can invoke this routine directly.
CREATE FUNCTION pv.erase_owner_records(target uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE person pv.owners; friends uuid[]; rooms uuid[];
BEGIN
 SELECT * INTO STRICT person FROM pv.owners WHERE id=target FOR UPDATE;
 friends=ARRAY(SELECT id FROM pv.friendships WHERE sender=person.id OR recipient=person.id ORDER BY id FOR UPDATE);
 PERFORM 1 FROM pv.agents WHERE owner_id=person.id ORDER BY id FOR UPDATE;
 rooms=ARRAY(SELECT id FROM pv.requests WHERE friend=ANY(friends) ORDER BY id FOR UPDATE);
 DELETE FROM pv.delivery_ack WHERE receipt_id=ANY(rooms);
 DELETE FROM pv.receipts WHERE id=ANY(rooms);
 DELETE FROM pv.answers WHERE request_id=ANY(rooms);
 DELETE FROM pv.room_jobs WHERE request_id=ANY(rooms);
 DELETE FROM pv.decision_jobs WHERE request_id=ANY(rooms);
 DELETE FROM pv.conversation_seats WHERE request_id=ANY(rooms);
 DELETE FROM pv.conversation_rooms WHERE request_id=ANY(rooms);
 DELETE FROM pv.meeting_routes WHERE request_id=ANY(rooms);
 DELETE FROM pv.requests WHERE id=ANY(rooms);
 DELETE FROM pv.commands WHERE owner_id=person.id OR reference=ANY(rooms)
     OR intent->>'friend'=ANY(friends::text[]);
 UPDATE pv.agents SET access_friend=NULL,access_fields='{}',revision=revision+1 WHERE access_friend=ANY(friends);
 DELETE FROM pv.grants WHERE friendship=ANY(friends);
 DELETE FROM pv.friendships WHERE id=ANY(friends);
 UPDATE pv.owners SET incoming_agent=NULL WHERE id=person.id;
 DELETE FROM pv.meeting_keys WHERE agent IN (SELECT id FROM pv.agents WHERE owner_id=person.id);
 DELETE FROM pv.agents WHERE owner_id=person.id;
 DELETE FROM pv.owner_daily_usage WHERE owner_id=person.id;
 DELETE FROM pv.sessions WHERE owner_id=person.id;
 DELETE FROM pv.consent_events WHERE owner_id=person.id;
 DELETE FROM pv.signup_email_links WHERE email=person.email;
 DELETE FROM pv.google_auth_flows WHERE email=person.email OR subject=person.google_subject;
 UPDATE pv.signup_invitations SET email_digest=NULL,revoked_at=coalesce(revoked_at,clock_timestamp())
 WHERE email_digest=encode(sha256(convert_to(person.email,'UTF8')),'hex');
 DELETE FROM pv.owners WHERE id=person.id;
END $$;
REVOKE ALL ON FUNCTION pv.erase_owner_records(uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION pv.erase_confirmed_owner(session_digest text, link_digest text, link_audience text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE target uuid;
BEGIN
 SELECT o.id INTO target FROM pv.owners o JOIN pv.sessions s ON o.id=s.owner_id
 JOIN pv.account_action_links l ON l.owner_id=o.id
 WHERE s.digest=session_digest AND s.expires_at>clock_timestamp()
   AND l.digest=link_digest AND l.purpose='deletion' AND l.audience=link_audience AND l.expires_at>clock_timestamp()
 FOR UPDATE OF o,l;
 IF NOT FOUND THEN RETURN false; END IF;
 PERFORM pv.erase_owner_records(target);
 RETURN true;
END $$;

CREATE FUNCTION pv.assert_restore_isolated() RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF current_database() !~ '^pv_restore_[0-9a-f]{32}$'
     OR EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid())
     OR EXISTS (SELECT FROM pg_roles WHERE (rolname IN ('pv_api','pv_room','pv_decision') OR
       (rolcanlogin AND NOT rolsuper AND (pg_has_role(oid,'pv_api','MEMBER') OR pg_has_role(oid,'pv_room','MEMBER')
         OR pg_has_role(oid,'pv_decision','MEMBER')))) AND has_database_privilege(oid,current_database(),'CONNECT'))
  THEN RAISE EXCEPTION 'Expected an isolated restore database with runtime connections disabled'; END IF;
END $$;
REVOKE ALL ON FUNCTION pv.assert_restore_isolated() FROM PUBLIC;
