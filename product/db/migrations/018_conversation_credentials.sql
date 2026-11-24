-- Keep the legacy connection API and owner console usable while isolating
-- scoped conversations from all connection-level decision projections.
ALTER TABLE pv.requests ADD COLUMN conversation_scoped boolean NOT NULL DEFAULT false;
CREATE TABLE pv.conversation_rooms (
 request_id uuid PRIMARY KEY REFERENCES pv.requests,
 kind text NOT NULL CHECK (kind IN ('request','meeting')),
 notice text NOT NULL, consent_b integer NOT NULL, incoming_rev integer NOT NULL,
 grant_rev integer NOT NULL, sender_rev integer NOT NULL, receiver_rev integer NOT NULL,
 expires_at timestamptz NOT NULL DEFAULT (clock_timestamp()+interval '24 hours')
);
CREATE TABLE pv.conversation_seats (
 request_id uuid NOT NULL REFERENCES pv.conversation_rooms, agent uuid NOT NULL REFERENCES pv.agents,
 side text NOT NULL CHECK(side IN ('sender','receiver')),
 binding_hash text NOT NULL CHECK(length(binding_hash)=64),
 nonce text NOT NULL, token_hash text NOT NULL UNIQUE CHECK(length(token_hash)=64),
 expires_at timestamptz NOT NULL, revoked_at timestamptz,
 PRIMARY KEY(request_id,side), UNIQUE(request_id,agent), CONSTRAINT conversation_binding_unique UNIQUE(agent,binding_hash)
);
GRANT SELECT,INSERT ON pv.conversation_rooms,pv.conversation_seats TO pv_api;
GRANT UPDATE(nonce,token_hash,expires_at,revoked_at) ON pv.conversation_seats TO pv_api;

CREATE VIEW pv.conversation_destinations AS
 SELECT f.id AS friend,oa.id AS sender,aa.id AS agent_a,ob.id AS recipient,ab.id AS agent_b,
 oa.consent_version AS notice,oa.consent_rev AS consent_a,ob.consent_rev AS consent_b,
 ob.incoming_rev,g.revision AS grant_rev,aa.meeting_authority_rev AS sender_rev,ab.meeting_authority_rev AS receiver_rev
 FROM pv.grants g JOIN pv.friendships f ON f.id=g.friendship
 JOIN pv.owners ob ON ob.id=g.owner_id AND ob.id IN (f.sender,f.recipient)
 JOIN pv.owners oa ON oa.id=CASE WHEN f.sender=ob.id THEN f.recipient ELSE f.sender END
 JOIN pv.agents aa ON aa.owner_id=oa.id
 JOIN pv.agents ab ON ab.id=ob.incoming_agent AND ab.owner_id=ob.id
 WHERE f.state='accepted' AND g.invite AND oa.consent_allowed AND ob.consent_allowed
 AND oa.consent_version=ob.consent_version
 AND aa.token_hash IS NOT NULL AND aa.revoked_at IS NULL AND aa.scopes @> ARRAY['requests','receipts']
 AND ab.token_hash IS NOT NULL AND ab.revoked_at IS NULL AND ab.scopes @> ARRAY['requests','receipts'];
CREATE VIEW pv.authorized_conversations AS
 SELECT c.request_id,c.kind,c.expires_at,v.notice,v.sender,v.recipient,v.agent_a,v.agent_b
 FROM pv.conversation_rooms c JOIN pv.requests r ON r.id=c.request_id
 JOIN pv.conversation_destinations v ON v.friend=r.friend AND v.sender=r.sender AND v.recipient=r.recipient
 AND v.agent_a=r.agent_a AND v.agent_b=r.agent_b AND r.conversation_scoped
 AND (v.notice,v.consent_a,v.consent_b,v.incoming_rev,v.grant_rev,v.sender_rev,v.receiver_rev)
     =(c.notice,r.consent_a,c.consent_b,c.incoming_rev,c.grant_rev,c.sender_rev,c.receiver_rev);
CREATE FUNCTION pv.conversation_destination(connection uuid,friendship uuid,version text)
RETURNS SETOF pv.conversation_destinations LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT v.* FROM pv.conversation_destinations v WHERE v.agent_a=connection AND v.friend=friendship AND v.notice=version FOR SHARE
$$;
CREATE FUNCTION pv.conversation_authority(room uuid,version text)
RETURNS SETOF pv.authorized_conversations LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT v.* FROM pv.authorized_conversations v WHERE v.request_id=room AND v.notice=version
 AND v.expires_at>clock_timestamp() FOR SHARE
$$;
GRANT SELECT ON pv.authorized_conversations TO pv_api;

CREATE FUNCTION pv.conversation_visible(id uuid,scoped boolean,agent uuid,room uuid)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 SELECT CASE WHEN agent IS NULL THEN true WHEN room IS NULL THEN NOT scoped ELSE scoped AND id=room END
$$;
-- Old receipt lists, reads, delivery queues and ACKs all call visible_receipts.
-- Qualify the room before the result is limited or used to update a delivery.
CREATE FUNCTION pv.visible_receipts(caller uuid,agent uuid,room uuid)
RETURNS TABLE(id uuid,friend text,proposal uuid,option integer,outcome text,released timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT r.id,o.display_name,r.proposal,t.option,t.outcome,r.release_at FROM pv.requests r JOIN pv.receipts t ON t.id=r.id
 JOIN pv.owners o ON o.id=CASE WHEN r.sender=caller THEN r.recipient ELSE r.sender END
 WHERE caller IN(r.sender,r.recipient) AND (agent IS NULL OR agent=CASE WHEN r.sender=caller THEN r.agent_a ELSE r.agent_b END)
 AND r.release_at<=statement_timestamp() AND r.status='approved' AND pv.conversation_visible(r.id,r.conversation_scoped,agent,room)
$$;
CREATE OR REPLACE FUNCTION pv.visible_receipts(caller uuid,agent uuid)
RETURNS TABLE(id uuid,friend text,proposal uuid,option integer,outcome text,released timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT * FROM pv.visible_receipts(caller,agent,NULL)
$$;
CREATE FUNCTION pv.released_receipt(caller uuid,agent uuid,receipt uuid,room uuid)
RETURNS TABLE(id uuid,friend text,proposal uuid,option integer,outcome text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT v.id,v.friend,v.proposal,v.option,v.outcome FROM pv.visible_receipts(caller,agent,room) v WHERE v.id=receipt
$$;

-- Scoped work cannot continue after the absolute deadline or after a
-- pinned owner's or connection's authority is removed and restored.
CREATE FUNCTION pv.guard_conversation_receipt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM pv.conversation_rooms WHERE request_id=NEW.id) THEN
   PERFORM 1 FROM pv.authorized_conversations WHERE request_id=NEW.id AND expires_at>clock_timestamp() FOR SHARE;
   IF NOT FOUND THEN NEW.outcome='unavailable'; NEW.option=NULL; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER guard_conversation_receipt BEFORE INSERT ON pv.receipts FOR EACH ROW EXECUTE FUNCTION pv.guard_conversation_receipt();
ALTER FUNCTION pv.room_inputs(uuid,uuid,text) RENAME TO meeting_room_inputs;
REVOKE EXECUTE ON FUNCTION pv.meeting_room_inputs(uuid,uuid,text) FROM pv_room;
CREATE FUNCTION pv.room_inputs(room uuid,capability uuid,notice text)
RETURNS TABLE(option_count integer,options_a integer[],options_b integer[],cutoff timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM pv.conversation_rooms c WHERE c.request_id=room) THEN
   PERFORM 1 FROM pv.conversation_authority(room,notice);
   IF NOT FOUND THEN RETURN; END IF;
 END IF;
 RETURN QUERY SELECT * FROM pv.meeting_room_inputs(room,capability,notice);
END $$;

-- Invalidating an unopened generic room frees its sender's outstanding-input
-- capacity, even if the original intake deadline is still in the future.
ALTER FUNCTION pv.reap() RENAME TO reap_meeting_routes;
REVOKE EXECUTE ON FUNCTION pv.reap_meeting_routes() FROM pv_decision;
CREATE FUNCTION pv.reap() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM pv.reap_meeting_routes();
 DELETE FROM pv.answers a USING pv.requests r,pv.conversation_rooms c
 WHERE a.request_id=r.id AND c.request_id=r.id AND c.kind='request' AND r.status='pending'
 AND (c.expires_at<=clock_timestamp() OR NOT EXISTS(SELECT 1 FROM pv.authorized_conversations v WHERE v.request_id=r.id));
END $$;

REVOKE ALL ON FUNCTION pv.conversation_visible(uuid,boolean,uuid,uuid),pv.released_receipt(uuid,uuid,uuid,uuid),
 pv.visible_receipts(uuid,uuid,uuid),pv.conversation_destination(uuid,uuid,text),pv.conversation_authority(uuid,text),
 pv.guard_conversation_receipt(),pv.room_inputs(uuid,uuid,text),pv.reap() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pv.conversation_visible(uuid,boolean,uuid,uuid),pv.released_receipt(uuid,uuid,uuid,uuid),
 pv.conversation_destination(uuid,uuid,text),pv.conversation_authority(uuid,text) TO pv_api;
GRANT EXECUTE ON FUNCTION pv.room_inputs(uuid,uuid,text) TO pv_room;
GRANT EXECUTE ON FUNCTION pv.reap() TO pv_decision;
