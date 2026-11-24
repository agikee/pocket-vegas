-- Only the receiving host owns the private key. The API delivers opaque bytes.
CREATE TABLE pv.meeting_keys (
 agent uuid PRIMARY KEY REFERENCES pv.agents,
 public_key bytea NOT NULL CHECK (octet_length(public_key)=32)
);
ALTER TABLE pv.agents ADD COLUMN meeting_authority_rev integer NOT NULL DEFAULT 1;
CREATE FUNCTION pv.bump_meeting_authority() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF (OLD.scopes @> ARRAY['requests','receipts']) IS DISTINCT FROM (NEW.scopes @> ARRAY['requests','receipts'])
    OR OLD.revoked_at IS DISTINCT FROM NEW.revoked_at THEN
   NEW.meeting_authority_rev=OLD.meeting_authority_rev+1;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER bump_meeting_authority BEFORE UPDATE OF scopes,revoked_at ON pv.agents
 FOR EACH ROW EXECUTE FUNCTION pv.bump_meeting_authority();

CREATE TABLE pv.meeting_routes (
 request_id uuid PRIMARY KEY REFERENCES pv.requests,
 recipient_agent uuid NOT NULL REFERENCES pv.agents,
 envelope bytea CHECK(octet_length(envelope) BETWEEN 61 AND 512),
 envelope_digest bytea NOT NULL CHECK(octet_length(envelope_digest)=32),
 consent_b integer NOT NULL, notice text NOT NULL, incoming_rev integer NOT NULL,
 grant_rev integer NOT NULL, sender_rev integer NOT NULL, receiver_rev integer NOT NULL,
 booking_authorized_at timestamptz, booked_at timestamptz,
 CHECK (booked_at IS NULL OR booking_authorized_at IS NOT NULL)
);
CREATE INDEX meeting_inbox ON pv.meeting_routes(recipient_agent,request_id) WHERE envelope IS NOT NULL;
GRANT SELECT,INSERT ON pv.meeting_keys TO pv_api;
GRANT SELECT,INSERT ON pv.meeting_routes TO pv_api;
GRANT UPDATE(booking_authorized_at,booked_at) ON pv.meeting_routes TO pv_api;

-- Authority snapshots ensure revoking and re-granting cannot revive old work.
CREATE VIEW pv.live_meeting_routes AS
 SELECT f.id AS friend, oa.id AS sender, aa.id AS agent_a, ob.id AS recipient,
        ab.id AS agent_b, k.public_key, oa.consent_version AS notice,
        oa.consent_rev AS consent_a, ob.consent_rev AS consent_b,
        ob.incoming_rev, g.revision AS grant_rev,
        aa.meeting_authority_rev AS sender_rev, ab.meeting_authority_rev AS receiver_rev
 FROM pv.grants g
 JOIN pv.friendships f ON f.id=g.friendship
 JOIN pv.owners ob ON ob.id=g.owner_id
 JOIN pv.owners oa ON oa.id=CASE WHEN f.sender=ob.id THEN f.recipient ELSE f.sender END
 JOIN pv.agents aa ON aa.owner_id=oa.id
 JOIN pv.agents ab ON ab.id=ob.incoming_agent AND ab.owner_id=ob.id
 JOIN pv.meeting_keys k ON k.agent=ab.id
 WHERE g.invite AND f.state='accepted' AND ob.id IN(f.sender,f.recipient)
 AND oa.consent_allowed AND ob.consent_allowed AND oa.consent_version=ob.consent_version
 AND aa.linked_at IS NOT NULL AND aa.revoked_at IS NULL AND aa.scopes @> ARRAY['requests','receipts']
 AND ab.linked_at IS NOT NULL AND ab.revoked_at IS NULL AND ab.scopes @> ARRAY['requests','receipts'];

CREATE VIEW pv.authorized_meetings AS
 SELECT m.request_id,m.notice FROM pv.meeting_routes m
 JOIN pv.requests r ON r.id=m.request_id
 JOIN pv.live_meeting_routes v ON v.friend=r.friend AND v.agent_a=r.agent_a
 AND v.agent_b=m.recipient_agent AND v.sender=r.sender AND v.recipient=r.recipient
 AND (v.notice,v.consent_a,v.consent_b,v.incoming_rev,v.grant_rev,v.sender_rev,v.receiver_rev)
    =(m.notice,r.consent_a,m.consent_b,m.incoming_rev,m.grant_rev,m.sender_rev,m.receiver_rev);
GRANT SELECT ON pv.live_meeting_routes,pv.authorized_meetings TO pv_api;

-- The underlying decision worker remains the sole producer of receipts.
-- Apply the extra routing/consent constraints immediately before finalization.
CREATE FUNCTION pv.guard_meeting_receipt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM pv.meeting_routes WHERE request_id=NEW.id) THEN
   PERFORM 1 FROM pv.authorized_meetings WHERE request_id=NEW.id FOR SHARE;
   IF NOT FOUND THEN NEW.option=NULL; NEW.outcome='unavailable'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER guard_meeting_receipt BEFORE INSERT ON pv.receipts
 FOR EACH ROW EXECUTE FUNCTION pv.guard_meeting_receipt();

-- Keep the existing session, slot, cutoff, and capability checks for all rooms.
ALTER FUNCTION pv.room_inputs(uuid,uuid,text) RENAME TO slot_room_inputs;
REVOKE EXECUTE ON FUNCTION pv.slot_room_inputs(uuid,uuid,text) FROM pv_room;
CREATE FUNCTION pv.room_inputs(room uuid,capability uuid,notice text)
RETURNS TABLE(option_count integer,options_a integer[],options_b integer[],cutoff timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM pv.meeting_routes m WHERE m.request_id=room) THEN
   PERFORM 1 FROM pv.authorized_meetings v WHERE v.request_id=room AND v.notice=$3 FOR SHARE;
   IF NOT FOUND THEN RETURN; END IF;
 END IF;
 RETURN QUERY SELECT * FROM pv.slot_room_inputs(room,capability,notice);
END $$;

CREATE FUNCTION pv.drop_meeting_envelope() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 UPDATE pv.meeting_routes SET envelope=NULL WHERE request_id=NEW.id AND envelope IS NOT NULL;
 RETURN NULL;
END $$;
CREATE TRIGGER drop_meeting_envelope AFTER UPDATE OF status ON pv.requests
 FOR EACH ROW WHEN (NEW.status <> 'pending') EXECUTE FUNCTION pv.drop_meeting_envelope();

ALTER FUNCTION pv.reap() RENAME TO reap_decisions;
REVOKE EXECUTE ON FUNCTION pv.reap_decisions() FROM pv_decision;
CREATE FUNCTION pv.reap() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM pv.reap_decisions();
 UPDATE pv.meeting_routes m SET envelope=NULL FROM pv.requests r
 WHERE r.id=m.request_id AND m.envelope IS NOT NULL AND
   (r.expires_at<=clock_timestamp() OR NOT EXISTS
      (SELECT 1 FROM pv.authorized_meetings v WHERE v.request_id=m.request_id));
END $$;
REVOKE ALL ON FUNCTION pv.bump_meeting_authority(),pv.guard_meeting_receipt(),
 pv.drop_meeting_envelope(),pv.reap(),pv.room_inputs(uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pv.reap() TO pv_decision;
GRANT EXECUTE ON FUNCTION pv.room_inputs(uuid,uuid,text) TO pv_room;

-- Lock the specific authorized principals across admission/delivery. API
-- callers need no write privileges on these joins or the private routing key.
CREATE FUNCTION pv.lock_meeting_route(connection uuid,relation uuid,version text)
RETURNS SETOF pv.live_meeting_routes LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT v.* FROM pv.live_meeting_routes v
 WHERE v.agent_a=connection AND v.friend=relation AND v.notice=version FOR SHARE
$$;
CREATE FUNCTION pv.meeting_permitted(meeting uuid,version text) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT 1 FROM pv.authorized_meetings v WHERE v.request_id=meeting AND v.notice=version FOR SHARE)
$$;
REVOKE ALL ON FUNCTION pv.lock_meeting_route(uuid,uuid,text),pv.meeting_permitted(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pv.lock_meeting_route(uuid,uuid,text),pv.meeting_permitted(uuid,text) TO pv_api;
