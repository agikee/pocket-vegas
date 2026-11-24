-- Release the reserved answer when the worker discards an unopened offer.
CREATE OR REPLACE FUNCTION pv.reap() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM pv.reap_decisions();
 WITH cleared AS (
   UPDATE pv.meeting_routes m SET envelope=NULL FROM pv.requests r
   WHERE r.id=m.request_id AND r.status='pending' AND m.envelope IS NOT NULL
   AND (r.expires_at<=clock_timestamp() OR NOT EXISTS
       (SELECT 1 FROM pv.authorized_meetings v WHERE v.request_id=m.request_id))
   RETURNING m.request_id
 )
 DELETE FROM pv.answers a USING cleared c WHERE a.request_id=c.request_id;
END $$;
