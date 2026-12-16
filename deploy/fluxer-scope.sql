-- Owner-only replacement of the approved name-sync scope.
-- Run from a private working directory with the reviewed CSV. See docs/operations.md.
\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE reviewed_targets (LIKE bananafederation.allowed_targets INCLUDING ALL) ON COMMIT DROP;
\copy reviewed_targets (guild_id,channel_id,hook_id,rename,bot_id,oldest_bucket) FROM 'approved-targets.csv' WITH (FORMAT csv, HEADER MATCH)
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_temp.reviewed_targets) THEN
        RAISE EXCEPTION 'Refusing empty target list';
    END IF;
END;
$$;
LOCK TABLE bananafederation.allowed_targets IN ACCESS EXCLUSIVE MODE;
DELETE FROM bananafederation.allowed_targets;
INSERT INTO bananafederation.allowed_targets (guild_id,channel_id,hook_id,rename,bot_id,oldest_bucket)
SELECT guild_id,channel_id,hook_id,rename,bot_id,oldest_bucket FROM pg_temp.reviewed_targets;
COMMIT;
