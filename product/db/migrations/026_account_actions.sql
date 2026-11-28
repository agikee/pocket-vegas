CREATE TABLE pv.account_action_links (
 owner_id uuid NOT NULL REFERENCES pv.owners ON DELETE CASCADE,
 purpose text NOT NULL CHECK (purpose IN ('password','deletion')),
 digest text PRIMARY KEY,
 audience text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '20 minutes'
);
CREATE INDEX action_by_owner ON pv.account_action_links(owner_id,purpose,created_at);
CREATE INDEX action_expiry ON pv.account_action_links(expires_at);
GRANT SELECT,INSERT,DELETE ON pv.account_action_links TO pv_api;
-- The API role cannot replace a password by issuing a direct UPDATE.
CREATE FUNCTION pv.reset_confirmed_password(link_digest text, link_audience text, encoded text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE target uuid;
BEGIN
 SELECT o.id INTO target FROM pv.owners o JOIN pv.account_action_links l ON l.owner_id=o.id
 WHERE l.digest=link_digest AND l.purpose='password' AND l.audience=link_audience
 AND l.expires_at>clock_timestamp() AND o.password_hash IS NOT NULL FOR UPDATE OF o;
 IF NOT FOUND OR encoded !~ '^s1:[a-f0-9]{32}:[a-f0-9]{64}$' THEN RETURN false; END IF;
 -- Recheck after acquiring the owner lock: a competing reset can have consumed every link.
 DELETE FROM pv.account_action_links WHERE digest=link_digest AND owner_id=target AND expires_at>clock_timestamp();
 IF NOT FOUND THEN RETURN false; END IF;
 UPDATE pv.owners SET password_hash=encoded WHERE id=target;
 DELETE FROM pv.sessions WHERE owner_id=target;
 DELETE FROM pv.account_action_links WHERE owner_id=target;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION pv.reset_confirmed_password(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pv.reset_confirmed_password(text,text,text) TO pv_api;

-- A deletion is authorized by both a current owner session and a matching mailbox proof.
-- The API login retains no general-purpose DELETE privilege on owners or shared requests.
CREATE FUNCTION pv.erase_confirmed_owner(session_digest text, link_digest text, link_audience text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE person pv.owners; friends uuid[]; rooms uuid[];
BEGIN
 SELECT o.* INTO person FROM pv.owners o JOIN pv.sessions s ON o.id=s.owner_id
 JOIN pv.account_action_links l ON l.owner_id=o.id
 WHERE s.digest=session_digest AND s.expires_at>clock_timestamp()
   AND l.digest=link_digest AND l.purpose='deletion' AND l.audience=link_audience AND l.expires_at>clock_timestamp()
 FOR UPDATE OF o,l;
 IF NOT FOUND THEN RETURN false; END IF;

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
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION pv.erase_confirmed_owner(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pv.erase_confirmed_owner(text,text,text) TO pv_api;
