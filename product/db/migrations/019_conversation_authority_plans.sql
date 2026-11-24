-- Each lookup has an exact room or connection/friendship pair. Cache the join
-- plan per database session while checking and locking live authority on every
-- call. CREATE OR REPLACE preserves the restricted EXECUTE grants from 018.
CREATE OR REPLACE FUNCTION pv.conversation_authority(room uuid,version text)
RETURNS SETOF pv.authorized_conversations LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog SET plan_cache_mode=force_generic_plan AS $$
BEGIN
 RETURN QUERY SELECT v.* FROM pv.authorized_conversations v
 WHERE v.request_id=room AND v.notice=version AND v.expires_at>clock_timestamp() FOR SHARE;
END $$;

CREATE OR REPLACE FUNCTION pv.conversation_destination(connection uuid,friendship uuid,version text)
RETURNS SETOF pv.conversation_destinations LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog SET plan_cache_mode=force_generic_plan AS $$
BEGIN
 RETURN QUERY SELECT v.* FROM pv.conversation_destinations v
 WHERE v.agent_a=connection AND v.friend=friendship AND v.notice=version FOR SHARE;
END $$;
