-- Operator view of capacity and waiting time. No room or owner identifiers.
CREATE FUNCTION pv.room_health() RETURNS TABLE (
 capacity integer, active integer, waiting bigint, oldest_wait_ms double precision
) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH pending AS (
   SELECT j.enqueued_at FROM pv.room_jobs j JOIN pv.requests r ON r.id=j.request_id
    WHERE j.claim IS NULL AND j.policy_version=1 AND r.status='approved' AND r.cutoff>statement_timestamp()
 )
 SELECT (SELECT count(*)::integer FROM pv.room_slots),
   (SELECT count(*)::integer FROM pv.room_slots s JOIN pg_stat_activity a
     ON a.pid=s.backend AND a.backend_start=s.connected_at),
   count(*),coalesce(1000*extract(epoch FROM statement_timestamp()-min(enqueued_at)),0)::double precision
 FROM pending
$$;
REVOKE ALL ON FUNCTION pv.room_health() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pv.room_health() TO pv_room;
