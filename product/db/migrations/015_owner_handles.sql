ALTER TABLE pv.owners ADD COLUMN handle text COLLATE "C",
    ADD COLUMN incoming_agent uuid REFERENCES pv.agents(id),
    ADD COLUMN incoming_rev integer NOT NULL DEFAULT 1 CHECK (incoming_rev > 0);
UPDATE pv.owners SET handle = 'pv_' || replace(id::text, '-', '');
ALTER TABLE pv.owners ALTER COLUMN handle SET DEFAULT ('pv_' || replace(gen_random_uuid()::text, '-', '')),
    ALTER COLUMN handle SET NOT NULL,
    ADD CONSTRAINT owner_handle_format CHECK (handle ~ '^[a-z][a-z0-9_]{2,39}$'),
    ADD CONSTRAINT owner_handle_unique UNIQUE (handle);
GRANT UPDATE(handle, incoming_agent, incoming_rev) ON pv.owners TO pv_api;
