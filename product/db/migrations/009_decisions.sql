CREATE TABLE pv.requests (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), key uuid NOT NULL, proposal uuid NOT NULL,
 option_count integer NOT NULL CHECK(option_count BETWEEN 1 AND 8),
 friend uuid NOT NULL REFERENCES pv.friendships, sender uuid NOT NULL REFERENCES pv.owners,
 recipient uuid NOT NULL REFERENCES pv.owners, agent_a uuid NOT NULL REFERENCES pv.agents, agent_b uuid REFERENCES pv.agents,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','declined','withdrawn')),
 revision integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL,
 consent_a integer NOT NULL, consent_b integer, cutoff timestamptz, release_at timestamptz,
 UNIQUE(sender,key), CHECK(sender<>recipient)
);
CREATE INDEX requests_sender ON pv.requests(sender,created_at);
CREATE INDEX requests_recipient ON pv.requests(recipient,created_at);
CREATE INDEX requests_due ON pv.requests(cutoff) WHERE status='approved';
CREATE TABLE pv.answers (
 request_id uuid REFERENCES pv.requests, agent_id uuid REFERENCES pv.agents, options integer[] NOT NULL,
 PRIMARY KEY(request_id,agent_id)
);
CREATE TABLE pv.room_jobs (request_id uuid PRIMARY KEY REFERENCES pv.requests, claim uuid UNIQUE, started_at timestamptz);
CREATE INDEX rooms_unclaimed ON pv.room_jobs(request_id) WHERE claim IS NULL;
CREATE TABLE pv.receipts (
 id uuid PRIMARY KEY REFERENCES pv.requests, option integer CHECK(option BETWEEN 1 AND 8),
 outcome text NOT NULL CHECK(outcome IN ('agreed','no_agreement','unavailable')),
 CHECK((outcome='agreed')=(option IS NOT NULL))
);
CREATE TABLE pv.delivery_ack (
 agent_id uuid REFERENCES pv.agents,receipt_id uuid REFERENCES pv.receipts, received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(agent_id,receipt_id)
);
GRANT SELECT,INSERT,UPDATE ON pv.requests TO pv_api;
GRANT SELECT,INSERT,DELETE ON pv.answers TO pv_api;
GRANT INSERT ON pv.room_jobs TO pv_api;

CREATE FUNCTION pv.room_inputs(room uuid, capability uuid, notice text)
RETURNS TABLE(option_count integer,options_a integer[],options_b integer[],cutoff timestamptz)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT r.option_count,va.options,vb.options,r.cutoff FROM pv.room_jobs j JOIN pv.requests r ON r.id=j.request_id
 JOIN pv.owners oa ON oa.id=r.sender JOIN pv.owners ob ON ob.id=r.recipient
 JOIN pv.agents aa ON aa.id=r.agent_a AND aa.owner_id=r.sender JOIN pv.agents ab ON ab.id=r.agent_b AND ab.owner_id=r.recipient
 JOIN pv.answers va ON va.request_id=r.id AND va.agent_id=aa.id JOIN pv.answers vb ON vb.request_id=r.id AND vb.agent_id=ab.id
 JOIN pv.grants g ON g.friendship=r.friend AND g.owner_id=r.recipient
 WHERE j.request_id=room AND j.claim=capability AND r.status='approved' AND r.cutoff>clock_timestamp()
 AND oa.consent_allowed AND ob.consent_allowed AND oa.consent_version=notice AND ob.consent_version=notice
 AND oa.consent_rev=r.consent_a AND ob.consent_rev=r.consent_b AND g.invite
 AND aa.revoked_at IS NULL AND ab.revoked_at IS NULL AND 'requests'=ANY(aa.scopes) AND 'requests'=ANY(ab.scopes)
 FOR SHARE OF r,oa,ob,aa,ab,g
$$;
CREATE FUNCTION pv.claim_room() RETURNS TABLE(id uuid,claim uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH next AS (SELECT j.request_id FROM pv.room_jobs j JOIN pv.requests r ON r.id=j.request_id
 WHERE j.claim IS NULL AND r.status='approved' AND r.cutoff>clock_timestamp()
 ORDER BY r.cutoff,r.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED)
 UPDATE pv.room_jobs j SET claim=gen_random_uuid(),started_at=clock_timestamp()
 FROM next WHERE j.request_id=next.request_id RETURNING j.request_id,j.claim
$$;
CREATE FUNCTION pv.finish_room(room uuid, capability uuid) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 DELETE FROM pv.room_jobs WHERE request_id=room AND claim=capability
$$;
CREATE FUNCTION pv.decide() RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE r pv.requests; chosen integer; valid boolean;
BEGIN
 SELECT q.* INTO r FROM pv.requests q WHERE q.status='approved' AND q.cutoff<=clock_timestamp()
 AND NOT EXISTS (SELECT 1 FROM pv.receipts t WHERE t.id=q.id)
 ORDER BY q.cutoff,q.id LIMIT 1 FOR UPDATE OF q SKIP LOCKED;
 IF NOT FOUND THEN RETURN NULL; END IF;
 -- Lock current grants and connections through release. Processor consent governs model calls.
 SELECT true INTO valid FROM pv.agents a JOIN pv.agents b ON b.id=r.agent_b
 JOIN pv.grants g ON g.friendship=r.friend AND g.owner_id=r.recipient
 WHERE a.id=r.agent_a AND a.owner_id=r.sender AND b.owner_id=r.recipient AND g.invite
 AND a.revoked_at IS NULL AND b.revoked_at IS NULL AND 'requests'=ANY(a.scopes) AND 'requests'=ANY(b.scopes)
 FOR SHARE OF a,b,g;
 IF valid AND (SELECT count(*)=2 FROM pv.answers WHERE request_id=r.id AND agent_id IN(r.agent_a,r.agent_b)) THEN
   SELECT min(i) INTO chosen FROM generate_series(1,r.option_count) i
    WHERE (SELECT bool_and(i=ANY(v.options)) FROM pv.answers v WHERE v.request_id=r.id);
   INSERT INTO pv.receipts VALUES(r.id,chosen,CASE WHEN chosen IS NULL THEN 'no_agreement' ELSE 'agreed' END);
 ELSE INSERT INTO pv.receipts VALUES(r.id,NULL,'unavailable');
 END IF;
 DELETE FROM pv.answers WHERE request_id=r.id;
 DELETE FROM pv.room_jobs WHERE request_id=r.id;
 RETURN r.id;
END $$;
CREATE FUNCTION pv.reap() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 DELETE FROM pv.answers a USING pv.requests r WHERE a.request_id=r.id AND (r.status IN ('withdrawn','declined') OR r.status='pending' AND r.expires_at<=clock_timestamp());
 DELETE FROM pv.room_jobs j USING pv.requests r WHERE j.request_id=r.id AND r.status='withdrawn';
 DELETE FROM pv.commands WHERE expires_at<clock_timestamp()-interval '1 day';
 DELETE FROM pv.sessions WHERE expires_at<clock_timestamp();
 DELETE FROM pv.auth_limits WHERE resets_at<clock_timestamp();
END $$;
CREATE FUNCTION pv.visible_receipts(caller uuid, agent uuid) RETURNS TABLE(id uuid,friend text,proposal uuid,option integer,outcome text,released timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT r.id,o.display_name,r.proposal,t.option,t.outcome,r.release_at FROM pv.requests r JOIN pv.receipts t ON t.id=r.id
 JOIN pv.owners o ON o.id=CASE WHEN r.sender=caller THEN r.recipient ELSE r.sender END
 WHERE caller IN(r.sender,r.recipient) AND (agent IS NULL OR agent=CASE WHEN r.sender=caller THEN r.agent_a ELSE r.agent_b END)
 AND r.release_at<=statement_timestamp() AND r.status='approved'
$$;
CREATE FUNCTION pv.released_receipts(caller uuid, agent uuid) RETURNS TABLE(id uuid,friend text,proposal uuid,option integer,outcome text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT v.id,v.friend,v.proposal,v.option,v.outcome FROM pv.visible_receipts(caller,agent) v ORDER BY v.released DESC,v.id LIMIT 100
$$;
CREATE FUNCTION pv.released_receipt(caller uuid, agent uuid, receipt uuid) RETURNS TABLE(id uuid,friend text,proposal uuid,option integer,outcome text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT v.id,v.friend,v.proposal,v.option,v.outcome FROM pv.visible_receipts(caller,agent) v WHERE v.id=receipt
$$;
CREATE FUNCTION pv.agent_deliveries(caller uuid, agent uuid, delivered boolean) RETURNS TABLE(id uuid,friend text,proposal uuid,option integer,outcome text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT v.id,v.friend,v.proposal,v.option,v.outcome FROM pv.visible_receipts(caller,agent) v
 JOIN pv.agents a ON a.id=agent AND a.owner_id=caller AND a.revoked_at IS NULL AND 'receipts'=ANY(a.scopes)
 WHERE delivered=EXISTS(SELECT 1 FROM pv.delivery_ack ack WHERE ack.agent_id=agent AND ack.receipt_id=v.id)
 ORDER BY CASE WHEN delivered THEN v.released END DESC,v.released,v.id LIMIT 32
$$;
CREATE FUNCTION pv.ack_delivery(caller uuid, agent uuid, receipt uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH allowed AS (SELECT v.id FROM pv.visible_receipts(caller,agent) v JOIN pv.agents a ON a.id=agent
 WHERE v.id=receipt AND a.owner_id=caller AND a.revoked_at IS NULL AND 'receipts'=ANY(a.scopes)),
 saved AS (INSERT INTO pv.delivery_ack(agent_id,receipt_id) SELECT agent,id FROM allowed ON CONFLICT DO NOTHING)
 SELECT EXISTS(SELECT 1 FROM allowed)
$$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA pv FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pv.claim_room(),pv.room_inputs(uuid,uuid,text),pv.finish_room(uuid,uuid) TO pv_room;
GRANT EXECUTE ON FUNCTION pv.decide(),pv.reap() TO pv_decision;
GRANT EXECUTE ON FUNCTION pv.released_receipts(uuid,uuid),pv.released_receipt(uuid,uuid,uuid),pv.agent_deliveries(uuid,uuid,boolean),pv.ack_delivery(uuid,uuid,uuid) TO pv_api;
