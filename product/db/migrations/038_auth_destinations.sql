-- 038_auth_destinations.sql
-- Expand destination allowlist on pv.google_auth_flows and pv.signup_email_links
-- to match all 12 supported agent host deep links and canonical friend-invite links.

DO $$
DECLARE
    tbl regclass;
    c record;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['pv.google_auth_flows'::regclass, 'pv.signup_email_links'::regclass]
    LOOP
        FOR c IN
            SELECT con.conname
            FROM pg_constraint con
            JOIN pg_attribute att
              ON att.attrelid = con.conrelid
             AND att.attnum = ANY(con.conkey)
            WHERE con.conrelid = tbl
              AND con.contype = 'c'
              AND att.attname = 'destination'
        LOOP
            EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', tbl, c.conname);
        END LOOP;
    END LOOP;
END
$$;

ALTER TABLE pv.google_auth_flows
    ADD CONSTRAINT google_auth_flows_destination_check CHECK (
        destination IN (
            'desk',
            'agents/link',
            'agents/link/codex',
            'agents/link/claude-code',
            'agents/link/claude-desktop',
            'agents/link/antigravity',
            'agents/link/cursor',
            'agents/link/windsurf',
            'agents/link/vscode',
            'agents/link/gemini-cli',
            'agents/link/generic',
            'agents/link/remote-mcp',
            'agents/link/dots',
            'agents/link/muse'
        )
        OR destination ~ '^friends/add/@[a-z][a-z0-9_]{2,39}$'
    );

ALTER TABLE pv.signup_email_links
    ADD CONSTRAINT signup_email_links_destination_check CHECK (
        destination IN (
            'desk',
            'agents/link',
            'agents/link/codex',
            'agents/link/claude-code',
            'agents/link/claude-desktop',
            'agents/link/antigravity',
            'agents/link/cursor',
            'agents/link/windsurf',
            'agents/link/vscode',
            'agents/link/gemini-cli',
            'agents/link/generic',
            'agents/link/remote-mcp',
            'agents/link/dots',
            'agents/link/muse'
        )
        OR destination ~ '^friends/add/@[a-z][a-z0-9_]{2,39}$'
    );
