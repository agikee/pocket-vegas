-- Owner-level default sharing rules ("allow what the original agent allows by default,
-- restrict any friend anytime"). Migrations 001-032 remain untouched.

ALTER TABLE pv.owners
  ADD COLUMN default_invite boolean NOT NULL DEFAULT true,
  ADD COLUMN default_profile_fields text[] NOT NULL DEFAULT ARRAY[
    'budget',
    'cuisine',
    'dietary_preferences',
    'dining_preferences',
    'pv_free_busy'
  ]::text[],
  ADD COLUMN default_profile_revision integer NOT NULL DEFAULT 1;

-- Existing pre-033 friendships keep their exact prior custom settings on upgrade;
-- all newly accepted friendships default to inheriting the owner's sharing defaults.
ALTER TABLE pv.grants
  ADD COLUMN profile_inherits_default boolean NOT NULL DEFAULT false;
ALTER TABLE pv.grants
  ALTER COLUMN profile_inherits_default SET DEFAULT true;

GRANT UPDATE(default_invite, default_profile_fields, default_profile_revision) ON pv.owners TO pv_api;
GRANT UPDATE(profile_inherits_default) ON pv.grants TO pv_api;
GRANT SELECT ON pv.practice_runs TO pv_api;

CREATE FUNCTION pv.emit_owner_settings_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.incoming_agent IS DISTINCT FROM OLD.incoming_agent THEN
    PERFORM pv.notify_owner_event(NEW.id, 'agents', 0);
  END IF;
  IF NEW.default_profile_revision IS DISTINCT FROM OLD.default_profile_revision
     OR NEW.default_invite IS DISTINCT FROM OLD.default_invite THEN
    PERFORM pv.notify_owner_event(NEW.id, 'friends', 0);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pv.emit_owner_settings_event() FROM PUBLIC;
CREATE TRIGGER emit_owner_settings_event AFTER UPDATE ON pv.owners
  FOR EACH ROW EXECUTE FUNCTION pv.emit_owner_settings_event();
