-- An absent agreement is meaningful for accounts created before this version.
ALTER TABLE pv.owners ADD COLUMN terms_version text,
    ADD COLUMN privacy_version text,
    ADD COLUMN agreement_accepted_at timestamptz,
    ADD CONSTRAINT complete_signup_agreement
        CHECK (num_nonnulls(terms_version, privacy_version, agreement_accepted_at) IN (0, 3));

-- Reserve each name once. Changing an owner's name never transfers an old
-- address to a different person, including during concurrent signups/renames.
CREATE TABLE pv.reserved_handles (handle text COLLATE "C" PRIMARY KEY);
INSERT INTO pv.reserved_handles(handle) SELECT handle FROM pv.owners;
CREATE FUNCTION pv.reserve_owner_handle() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND OLD.handle = NEW.handle THEN RETURN NEW; END IF;
    INSERT INTO pv.reserved_handles(handle) VALUES (NEW.handle);
    RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION pv.reserve_owner_handle() FROM PUBLIC;
CREATE TRIGGER reserve_owner_handle AFTER INSERT OR UPDATE OF handle ON pv.owners
    FOR EACH ROW EXECUTE FUNCTION pv.reserve_owner_handle();
ALTER TABLE pv.owners ALTER COLUMN handle DROP DEFAULT;
