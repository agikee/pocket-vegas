-- 037_remote_local_interop.sql
-- Enable mixed-mode numbered friend decisions (Remote /mcp <-> Local connector)
-- while preserving strict local chat-to-chat isolation and local-only meeting/shortlist routing.

-- Defense-in-depth: meeting and shortlist routes strictly require local connectors
-- with an active X25519 meeting key and non-suspended owners.
CREATE OR REPLACE VIEW pv.live_meeting_routes AS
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
 AND oa.suspended_at IS NULL AND ob.suspended_at IS NULL
 AND oa.consent_allowed AND ob.consent_allowed AND oa.consent_version=ob.consent_version
 AND aa.host NOT IN ('remote-mcp','dots','muse')
 AND aa.linked_at IS NOT NULL AND aa.revoked_at IS NULL AND aa.scopes @> ARRAY['requests','receipts']
 AND ab.host NOT IN ('remote-mcp','dots','muse')
 AND ab.linked_at IS NOT NULL AND ab.revoked_at IS NULL AND ab.scopes @> ARRAY['requests','receipts'];

-- Conversation destinations for numbered requests accept either active local connectors
-- (token_hash present) or active remote-mcp/dots agents (linked_at + live hosted_grants row).
CREATE OR REPLACE VIEW pv.conversation_destinations AS
 SELECT f.id AS friend, oa.id AS sender, aa.id AS agent_a, ob.id AS recipient, ab.id AS agent_b,
        oa.consent_version AS notice, oa.consent_rev AS consent_a, ob.consent_rev AS consent_b,
        ob.incoming_rev, g.revision AS grant_rev,
        aa.meeting_authority_rev AS sender_rev, ab.meeting_authority_rev AS receiver_rev
 FROM pv.grants g
 JOIN pv.friendships f ON f.id=g.friendship
 JOIN pv.owners ob ON ob.id=g.owner_id AND ob.id IN (f.sender,f.recipient)
 JOIN pv.owners oa ON oa.id=CASE WHEN f.sender=ob.id THEN f.recipient ELSE f.sender END
 JOIN pv.agents aa ON aa.owner_id=oa.id
 JOIN pv.agents ab ON ab.id=ob.incoming_agent AND ab.owner_id=ob.id
 WHERE f.state='accepted' AND g.invite AND oa.consent_allowed AND ob.consent_allowed
 AND oa.suspended_at IS NULL AND ob.suspended_at IS NULL
 AND oa.consent_version=ob.consent_version
 AND aa.revoked_at IS NULL AND aa.scopes @> ARRAY['requests','receipts']
 AND (
   (aa.host NOT IN ('remote-mcp','dots','muse') AND aa.token_hash IS NOT NULL)
   OR (aa.host IN ('remote-mcp','dots') AND aa.linked_at IS NOT NULL
       AND EXISTS (SELECT 1 FROM pv.hosted_grants hg WHERE hg.agent = aa.id))
 )
 AND ab.revoked_at IS NULL AND ab.scopes @> ARRAY['requests','receipts']
 AND (
   (ab.host NOT IN ('remote-mcp','dots','muse') AND ab.token_hash IS NOT NULL)
   OR (ab.host IN ('remote-mcp','dots') AND ab.linked_at IS NOT NULL
       AND EXISTS (SELECT 1 FROM pv.hosted_grants hg WHERE hg.agent = ab.id))
 );

-- Visibility gate for requests and receipts:
-- - Signed-in owner console (agent IS NULL): full visibility.
-- - Local connector with a room bearer (room IS NOT NULL): strictly that single room.
-- - Unscoped requests (NOT scoped): visible to participating agents.
-- - Scoped requests with room IS NULL:
--     * Local connectors are ALWAYS denied (strict local chat-to-chat isolation).
--     * Participating remote-mcp/dots agents may see plain numbered ('request') rooms
--       (never 'meeting' or 'shortlist' rooms) where they are agent_a or agent_b.
CREATE OR REPLACE FUNCTION pv.conversation_visible(id uuid, scoped boolean, agent uuid, room uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT CASE
   WHEN $3 IS NULL THEN true
   WHEN $4 IS NOT NULL THEN $2 AND $1 = $4
   WHEN NOT $2 THEN true
   ELSE EXISTS (
     SELECT 1
     FROM pv.agents a
     JOIN pv.requests r ON r.id = $1
     JOIN pv.conversation_rooms c ON c.request_id = $1
     WHERE a.id = $3
       AND a.host IN ('remote-mcp','dots')
       AND a.revoked_at IS NULL
       AND a.id IN (r.agent_a, r.agent_b)
       AND c.kind = 'request'
       AND NOT EXISTS (SELECT 1 FROM pv.shared_shortlists s WHERE s.request_id = $1)
   )
 END
$$;

REVOKE ALL ON FUNCTION pv.conversation_visible(uuid,boolean,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pv.conversation_visible(uuid,boolean,uuid,uuid) TO pv_api;
