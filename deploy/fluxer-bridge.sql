-- Install as a trusted Fluxer owner. Provision a dedicated, unprivileged
-- login separately. Set -v bridge_role=LOGIN to override bananafederation_bridge.
-- Never pass passwords through this script.
\set ON_ERROR_STOP on
\if :{?guild_id}
\else
    DO $$ BEGIN RAISE EXCEPTION 'Missing guild_id. Supply -v guild_id=... -v bot_id=...'; END $$;
\endif
\if :{?bot_id}
\else
    DO $$ BEGIN RAISE EXCEPTION 'Missing bot_id. Supply -v guild_id=... -v bot_id=...'; END $$;
\endif
\if :{?bridge_role}
\else
    \set bridge_role bananafederation_bridge
\endif
BEGIN;
SELECT pg_catalog.set_config('bananafederation.bridge_role', :'bridge_role', true);
CREATE SCHEMA IF NOT EXISTS bananafederation;
REVOKE ALL ON SCHEMA bananafederation FROM PUBLIC;
GRANT USAGE ON SCHEMA bananafederation TO :"bridge_role";

-- The owner registers each guild once. An empty table denies all writes.
CREATE TABLE IF NOT EXISTS bananafederation.allowed_guilds (
    guild_id text PRIMARY KEY CHECK (guild_id ~ '^[0-9]{1,20}$'),
    bot_id text NOT NULL CHECK (bot_id ~ '^[0-9]{1,20}$')
);
REVOKE ALL ON bananafederation.allowed_guilds FROM PUBLIC, :"bridge_role";

-- Refuse an installation that would let the caller bypass the functions.
DO $$
DECLARE
    bridge_name text := current_setting('bananafederation.bridge_role');
    bridge_oid oid := quote_ident(bridge_name)::regrole;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles
               WHERE oid = bridge_oid
                 AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)) THEN
        RAISE EXCEPTION 'Bridge role % has privileged role attributes', bridge_name;
    ELSIF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members
                  WHERE member = bridge_oid) THEN
        RAISE EXCEPTION 'Bridge role % must not be a member of another role', bridge_name;
    ELSIF EXISTS (SELECT 1 FROM pg_catalog.pg_class
                  WHERE relowner = bridge_oid
                    AND oid IN ('bananafederation.allowed_guilds'::regclass,
                                'public.fluxer_kv'::regclass)) THEN
        RAISE EXCEPTION 'Bridge role % must not own allowed_guilds or fluxer_kv', bridge_name;
    ELSIF has_table_privilege(bridge_oid, 'public.fluxer_kv', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR has_any_column_privilege(bridge_oid, 'public.fluxer_kv', 'SELECT,INSERT,UPDATE,REFERENCES') THEN
        RAISE EXCEPTION 'Bridge role % has direct access to public.fluxer_kv', bridge_name;
    ELSIF has_table_privilege(bridge_oid, 'bananafederation.allowed_guilds', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR has_any_column_privilege(bridge_oid, 'bananafederation.allowed_guilds', 'SELECT,INSERT,UPDATE,REFERENCES') THEN
        RAISE EXCEPTION 'Bridge role % has direct access to allowed_guilds', bridge_name;
    ELSIF has_schema_privilege(bridge_oid, 'bananafederation', 'CREATE') THEN
        RAISE EXCEPTION 'Bridge role % can create objects in bananafederation', bridge_name;
    END IF;
END;
$$;

INSERT INTO bananafederation.allowed_guilds (guild_id, bot_id)
VALUES (:'guild_id', :'bot_id')
ON CONFLICT (guild_id) DO UPDATE SET bot_id = EXCLUDED.bot_id;

-- Remove previous signatures and grants in this schema only.
DROP FUNCTION IF EXISTS bananafederation.give_webhook_threads(text);
DROP FUNCTION IF EXISTS bananafederation.set_webhook_names(text[], text);
DROP FUNCTION IF EXISTS bananafederation.set_webhook_names(text[], text, text[]);
DROP FUNCTION IF EXISTS bananafederation.give_webhook_threads(text, text, text[], text[]);
DROP FUNCTION IF EXISTS bananafederation.lower_created_buckets(jsonb);
DROP TABLE IF EXISTS bananafederation.allowed_targets;

-- Bump installer_version when the bridge requires a new installation.
CREATE OR REPLACE FUNCTION bananafederation.storage_contract()
RETURNS TABLE (installer_version integer, column_types jsonb, primary_key text)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT 1 AS installer_version,
        (SELECT jsonb_object_agg(attname, format_type(atttypid, atttypmod))
         FROM pg_attribute WHERE attrelid = to_regclass('public.fluxer_kv')
         AND attnum > 0 AND NOT attisdropped),
        (SELECT pg_get_constraintdef(oid) FROM pg_constraint
         WHERE conrelid = to_regclass('public.fluxer_kv') AND contype = 'p');
$$;

REVOKE ALL ON FUNCTION bananafederation.storage_contract() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bananafederation.storage_contract() TO :"bridge_role";

-- A pass can verify a guild and bot without reading the scope table directly.
CREATE OR REPLACE FUNCTION bananafederation.guild_allowed(p_guild text, p_bot text)
RETURNS boolean
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT EXISTS (SELECT 1 FROM bananafederation.allowed_guilds
                   WHERE guild_id = p_guild AND bot_id = p_bot);
$$;

REVOKE ALL ON FUNCTION bananafederation.guild_allowed(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bananafederation.guild_allowed(text, text) TO :"bridge_role";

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
    UPDATE public.fluxer_kv m
    SET row_data = row_data || jsonb_build_object('webhook_name', p_name),
        updated_at = now()
    FROM unnest(p_keys, p_hooks) AS owned(k, hook)
    WHERE table_name = 'messages'
      AND row_key = owned.k
      AND owned.hook ~ '^[0-9]{1,20}$'
      AND row_data -> 'webhook_id' ->> 'value' = owned.hook
      AND jsonb_typeof(row_data -> 'webhook_id') = 'object'
      AND COALESCE(jsonb_typeof(row_data -> 'author_id'), 'null') = 'null'
      AND row_data ->> 'webhook_name' IS DISTINCT FROM p_name
      AND (SELECT c.row_data -> 'guild_id' ->> 'value'
           FROM public.fluxer_kv c
           WHERE c.table_name = 'channels'
             AND c.row_key = '{"__fluxer_type":"bigint","value":"'
                 || (m.row_data -> 'channel_id' ->> 'value') || '"}' || chr(31) || 'false')
          IN (SELECT guild_id FROM bananafederation.allowed_guilds);
    GET DIAGNOSTICS changed = ROW_COUNT;
    RETURN changed;
END;
$$;

REVOKE ALL ON FUNCTION bananafederation.set_webhook_names(text[], text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bananafederation.set_webhook_names(text[], text, text[]) TO :"bridge_role";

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
      AND c.row_key IN (
          SELECT '{"__fluxer_type":"bigint","value":"' || id || '"}' || chr(31) || 'false'
          FROM unnest(p_threads) AS threads(id) WHERE id ~ '^[0-9]{1,20}$')
      AND c.row_data -> 'owner_id' ->> 'value' = ANY(p_hooks)
      AND EXISTS (SELECT 1 FROM bananafederation.allowed_guilds a
                  WHERE a.guild_id = p_guild AND a.bot_id = p_owner)
      AND (c.row_data ->> 'type') IN ('10', '11', '12')
      AND c.row_data -> 'owner_id' ->> 'value' IN (
          SELECT w.row_data -> 'webhook_id' ->> 'value'
          FROM public.fluxer_kv w WHERE w.table_name = 'webhooks');
    GET DIAGNOSTICS changed = ROW_COUNT;
    RETURN changed;
END;
$$;

REVOKE ALL ON FUNCTION bananafederation.give_webhook_threads(text, text, text[], text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bananafederation.give_webhook_threads(text, text, text[], text[]) TO :"bridge_role";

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
      AND (SELECT c.row_data -> 'guild_id' ->> 'value'
           FROM public.fluxer_kv c
           WHERE c.table_name = 'channels'
             AND c.row_key = '{"__fluxer_type":"bigint","value":"' || b.channel_id || '"}' || chr(31) || 'false')
          IN (SELECT guild_id FROM bananafederation.allowed_guilds)
      AND s.row_key = '{"__fluxer_type":"bigint","value":"' || b.channel_id || '"}'
      AND COALESCE((s.row_data ->> 'created_bucket')::integer, 2147483647) > b.bucket;
    GET DIAGNOSTICS changed = ROW_COUNT;
    RETURN changed;
END;
$$;

REVOKE ALL ON FUNCTION bananafederation.lower_created_buckets(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bananafederation.lower_created_buckets(jsonb) TO :"bridge_role";

COMMIT;
