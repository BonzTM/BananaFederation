-- Install as a trusted Fluxer owner. Provision a dedicated, unprivileged
-- bananafederation_bridge login separately. Never pass passwords through this script.
\set ON_ERROR_STOP on
BEGIN;
CREATE SCHEMA IF NOT EXISTS bananafederation;
REVOKE ALL ON SCHEMA bananafederation FROM PUBLIC;
GRANT USAGE ON SCHEMA bananafederation TO bananafederation_bridge;

-- Only the owner manages these exact grants. Empty means deny.
-- One record per channel or thread and webhook. Optional permissions are
-- independent. A search floor is the oldest authorized bucket.
CREATE TABLE IF NOT EXISTS bananafederation.allowed_targets (
    guild_id text NOT NULL CHECK (guild_id ~ '^[0-9]{1,20}$'),
    channel_id text NOT NULL CHECK (channel_id ~ '^[0-9]{1,20}$'),
    hook_id text NOT NULL CHECK (hook_id ~ '^[0-9]{1,20}$'),
    rename boolean NOT NULL DEFAULT false,
    bot_id text CHECK (bot_id ~ '^[0-9]{1,20}$'),
    oldest_bucket integer CHECK (oldest_bucket >= 0),
    PRIMARY KEY (channel_id, hook_id)
);
REVOKE ALL ON bananafederation.allowed_targets FROM PUBLIC, bananafederation_bridge;

-- Refuse an installation that would let the caller bypass the functions.
DO $$
BEGIN
    IF has_table_privilege('bananafederation_bridge', 'public.fluxer_kv', 'INSERT,UPDATE,DELETE,TRUNCATE')
        OR has_table_privilege('bananafederation_bridge', 'bananafederation.allowed_targets', 'INSERT,UPDATE,DELETE,TRUNCATE')
        OR has_schema_privilege('bananafederation_bridge', 'bananafederation', 'CREATE') THEN
        RAISE EXCEPTION 'bananafederation_bridge must be an unprivileged dedicated role';
    END IF;
END;
$$;

-- Remove the previous unscoped entry points in the same transaction.
DROP FUNCTION IF EXISTS bananafederation.give_webhook_threads(text);
DROP FUNCTION IF EXISTS bananafederation.set_webhook_names(text[], text);
-- Sets webhook_name on up to 500 messages, given by their fluxer_kv row
-- keys. Only rows that are webhook messages with no user author change.
-- Returns how many rows changed.
CREATE OR REPLACE FUNCTION bananafederation.set_webhook_names(p_keys text[], p_name text, p_hooks text[])
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    changed integer;
BEGIN
    IF p_keys IS NULL OR p_hooks IS NULL OR cardinality(p_keys) <> cardinality(p_hooks) OR cardinality(p_keys) > 500 THEN
        RAISE EXCEPTION 'set_webhook_names takes 0 to 500 keys';
    END IF;
    IF p_name IS NULL OR char_length(btrim(p_name)) = 0
        OR char_length(p_name) > 80 THEN
        RAISE EXCEPTION 'set_webhook_names needs a name of 1 to 80 characters';
    END IF;
    UPDATE public.fluxer_kv
    SET row_data = row_data || jsonb_build_object('webhook_name', p_name),
        updated_at = now()
    FROM unnest(p_keys, p_hooks) AS owned(k, hook)
    WHERE table_name = 'messages'
      AND row_key = owned.k
      AND EXISTS (SELECT 1 FROM bananafederation.allowed_targets a
                  WHERE a.channel_id = row_data -> 'channel_id' ->> 'value'
                  AND a.hook_id = owned.hook AND a.rename)
      AND owned.hook ~ '^[0-9]{1,20}$'
      AND row_data -> 'webhook_id' ->> 'value' = owned.hook
      AND jsonb_typeof(row_data -> 'webhook_id') = 'object'
      AND COALESCE(jsonb_typeof(row_data -> 'author_id'), 'null') = 'null'
      AND row_data ->> 'webhook_name' IS DISTINCT FROM p_name;
    GET DIAGNOSTICS changed = ROW_COUNT;
    RETURN changed;
END;
$$;

REVOKE ALL ON FUNCTION bananafederation.set_webhook_names(text[], text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bananafederation.set_webhook_names(text[], text, text[]) TO bananafederation_bridge;

-- Gives threads a webhook owns to p_owner (the bot's user ID). Guild-sync
-- creates forum posts through a webhook, and Fluxer then shows the OP tag
-- on every copy, because each copy's author is that same webhook
-- (fluxer_app ForumChannelUtils.ts isOriginalPoster). Threads people start
-- keep their owner. Returns how many threads changed.
CREATE OR REPLACE FUNCTION bananafederation.give_webhook_threads(p_owner text, p_guild text, p_threads text[], p_hooks text[])
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    changed integer;
BEGIN
    IF p_guild IS NULL OR p_guild !~ '^[0-9]{1,20}$'
        OR p_threads IS NULL OR cardinality(p_threads) > 5000
        OR p_hooks IS NULL OR cardinality(p_hooks) > 1000 THEN
        RAISE EXCEPTION 'Invalid guild, thread or webhook scope';
    END IF;
    IF p_owner IS NULL OR p_owner !~ '^[0-9]{1,20}$' THEN
        RAISE EXCEPTION 'give_webhook_threads needs a user ID';
    END IF;
    UPDATE public.fluxer_kv c
    SET row_data = c.row_data || jsonb_build_object('owner_id',
            jsonb_build_object('__fluxer_type', 'bigint', 'value', p_owner)),
        updated_at = now()
    WHERE c.table_name = 'channels'
      AND c.row_data -> 'guild_id' ->> 'value' = p_guild
      AND c.row_data -> 'channel_id' ->> 'value' = ANY(p_threads)
      AND c.row_data -> 'owner_id' ->> 'value' = ANY(p_hooks)
      AND EXISTS (SELECT 1 FROM bananafederation.allowed_targets a
                  WHERE a.guild_id = p_guild AND a.bot_id = p_owner
                  AND a.channel_id = c.row_data -> 'channel_id' ->> 'value'
                  AND a.hook_id = c.row_data -> 'owner_id' ->> 'value')
      AND (c.row_data ->> 'type') IN ('10', '11', '12')
      AND c.row_data -> 'owner_id' ->> 'value' IN (
          SELECT w.row_data -> 'webhook_id' ->> 'value'
          FROM public.fluxer_kv w WHERE w.table_name = 'webhooks');
    GET DIAGNOSTICS changed = ROW_COUNT;
    RETURN changed;
END;
$$;

REVOKE ALL ON FUNCTION bananafederation.give_webhook_threads(text, text, text[], text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bananafederation.give_webhook_threads(text, text, text[], text[]) TO bananafederation_bridge;

-- Sets channel_state.created_bucket to at most the given bucket, for up to
-- 1000 channels. Fluxer's search rebuild never lists messages below a
-- channel's created_bucket (fluxer_api MessageDataRepository.ts:152), and
-- every new message resets it to the channel's creation bucket
-- (MessageDataRepository.ts:547,565). BananaFederation moved history copies to
-- their Discord IDs, years before the channels were created, so it keeps
-- the value lowered. p_buckets: [{"channel_id": "<id>", "bucket": <int>}].
-- Returns how many channels changed.
CREATE OR REPLACE FUNCTION bananafederation.lower_created_buckets(p_buckets jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    changed integer;
BEGIN
    IF p_buckets IS NULL OR jsonb_typeof(p_buckets) <> 'array'
        OR jsonb_array_length(p_buckets) > 1000 THEN
        RAISE EXCEPTION 'lower_created_buckets takes an array of up to 1000 entries';
    END IF;
    UPDATE public.fluxer_kv s
    SET row_data = s.row_data || jsonb_build_object('created_bucket', b.bucket),
        updated_at = now()
    FROM jsonb_to_recordset(p_buckets) AS b(channel_id text, bucket integer)
    WHERE s.table_name = 'channel_state'
      AND b.channel_id ~ '^[0-9]{1,20}$'
      AND b.bucket >= 0
      AND s.row_data -> 'channel_id' ->> 'value' = b.channel_id
      AND EXISTS (SELECT 1 FROM bananafederation.allowed_targets a
                  WHERE a.channel_id = b.channel_id AND b.bucket >= a.oldest_bucket)
      AND s.row_key = '{"__fluxer_type":"bigint","value":"' || b.channel_id || '"}'
      AND COALESCE((s.row_data ->> 'created_bucket')::integer, 2147483647) > b.bucket;
    GET DIAGNOSTICS changed = ROW_COUNT;
    RETURN changed;
END;
$$;

REVOKE ALL ON FUNCTION bananafederation.lower_created_buckets(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bananafederation.lower_created_buckets(jsonb) TO bananafederation_bridge;

COMMIT;
