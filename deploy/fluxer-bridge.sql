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
-- This grant affects every registered guild. Omit the option to withdraw it.
\if :{?message_ownership}
    SELECT :'message_ownership' COLLATE "C" = 'on' AS install_ownership \gset
    \if :install_ownership
    \else
        DO $$ BEGIN RAISE EXCEPTION 'message_ownership must be on. Supply -v message_ownership=on or omit it.'; END $$;
    \endif
\else
    \set install_ownership false
\endif
\if :{?webhook_rotation}
    SELECT :'webhook_rotation' COLLATE "C" = 'on' AS install_rotation \gset
    \if :install_rotation
    \else
        DO $$ BEGIN RAISE EXCEPTION 'webhook_rotation must be on. Supply -v webhook_rotation=on or omit it.'; END $$;
    \endif
\else
    \set install_rotation false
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

DROP FUNCTION IF EXISTS bananafederation.give_threads_to_member(text, text, text[], boolean);
DROP FUNCTION IF EXISTS bananafederation.give_messages_to_member(text, text, text[], text[], boolean);
DROP FUNCTION IF EXISTS bananafederation.rotate_webhook_token(text,text,text,text,boolean);
DROP FUNCTION IF EXISTS bananafederation.guild_allowed(text, text);
DROP FUNCTION IF EXISTS bananafederation.storage_contract();

-- Bump installer_version when the bridge requires a new installation.
CREATE OR REPLACE FUNCTION bananafederation.storage_contract()
RETURNS TABLE (installer_version integer, column_types jsonb, primary_key text, ownership_layout jsonb, rotation_layout jsonb)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT 3 AS installer_version,
        (SELECT jsonb_object_agg(attname, format_type(atttypid, atttypmod))
         FROM pg_attribute WHERE attrelid = to_regclass('public.fluxer_kv')
         AND attnum > 0 AND NOT attisdropped),
        (SELECT pg_get_constraintdef(oid) FROM pg_constraint
         WHERE conrelid = to_regclass('public.fluxer_kv') AND contype = 'p'),
        '{
  "users": [
    "user_id",
    "bot",
    "system"
  ],
  "guild_members": [
    "guild_id",
    "user_id"
  ],
  "webhooks": [
    "webhook_id",
    "webhook_token",
    "guild_id",
    "creator_id"
  ],
  "channels": [
    "channel_id",
    "soft_deleted",
    "guild_id",
    "owner_id",
    "type",
    "parent_id"
  ],
  "messages": [
    "channel_id",
    "bucket",
    "message_id",
    "author_id",
    "webhook_id",
    "webhook_name",
    "webhook_avatar_hash"
  ],
  "messages_by_author_id_v2": [
    "author_id",
    "message_id",
    "channel_id"
  ]
}'::jsonb,
        '{"webhooks":["webhook_id","webhook_token","type","guild_id","channel_id","creator_id"],
          "channels":["channel_id","soft_deleted","guild_id"]}'::jsonb;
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

\if :install_ownership
-- Fluxer Tables.ts and PostgresKvQueryExecutor.keyFromColumns. Construct
-- compact key parts directly: jsonb::text changes field order and spacing.
CREATE FUNCTION bananafederation.give_messages_to_member(
    p_guild text, p_user text, p_channels text[], p_messages text[], p_apply boolean)
RETURNS TABLE(message_id text, outcome text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '3s'
AS $$
DECLARE
    digits CONSTANT text := '^[0-9]{1,19}$';
    prefix CONSTANT text := '{"__fluxer_type":"bigint","value":"';
    g text := prefix || p_guild || '"}';
    u text := prefix || p_user || '"}';
    bot text;
    pair record;
    c text;
    m text;
    k text;
    author_key text;
    data jsonb;
BEGIN
    IF p_guild IS NULL OR p_user IS NULL OR p_guild !~ digits OR p_user !~ digits
       OR p_channels IS NULL OR p_messages IS NULL OR p_apply IS NULL
       OR cardinality(p_channels) <> cardinality(p_messages)
       OR cardinality(p_channels) > 500 THEN
        RAISE EXCEPTION 'Invalid ownership request';
    END IF;
    IF p_apply THEN
        SELECT bot_id INTO bot FROM bananafederation.allowed_guilds WHERE guild_id = p_guild FOR SHARE;
    ELSE
        SELECT bot_id INTO bot FROM bananafederation.allowed_guilds WHERE guild_id = p_guild;
    END IF;
    IF NOT FOUND THEN RAISE EXCEPTION 'Guild not registered'; END IF;
    IF p_user = bot OR NOT EXISTS (
        SELECT FROM public.fluxer_kv
        WHERE table_name = 'users' AND row_key = u
          AND (expires_at IS NULL OR expires_at > now())
          AND coalesce(row_data->>'bot', 'false') = 'false'
          AND coalesce(row_data->>'system', 'false') = 'false'
    ) THEN RAISE EXCEPTION 'Invalid ownership target'; END IF;
    IF NOT EXISTS (
        SELECT FROM public.fluxer_kv WHERE table_name = 'guild_members'
          AND row_key = g || chr(31) || u AND (expires_at IS NULL OR expires_at > now())
    ) THEN RAISE EXCEPTION 'Invalid ownership target' USING ERRCODE = 'BF001'; END IF;

    FOR pair IN SELECT * FROM unnest(p_channels, p_messages) AS ids(ch, msg)
                WHERE ch ~ digits AND msg ~ digits ORDER BY ch, msg LOOP
        CONTINUE WHEN pair.ch::numeric > 9223372036854775807 OR pair.msg::numeric > 9223372036854775807;
        c := prefix || pair.ch || '"}';
        m := prefix || pair.msg || '"}';
        k := c || chr(31) || ((pair.msg::bigint >> 22) / 864000000)::text || chr(31) || m;
        IF p_apply THEN
            SELECT row_data INTO data FROM public.fluxer_kv
            WHERE table_name = 'messages' AND row_key = k
              AND (expires_at IS NULL OR expires_at > now()) FOR UPDATE;
        ELSE
            SELECT row_data INTO data FROM public.fluxer_kv
            WHERE table_name = 'messages' AND row_key = k
              AND (expires_at IS NULL OR expires_at > now());
        END IF;
        CONTINUE WHEN NOT FOUND OR data->'message_id' IS DISTINCT FROM m::jsonb
            OR data->'channel_id' IS DISTINCT FROM c::jsonb
            OR jsonb_typeof(data->'webhook_id') IS DISTINCT FROM 'object'
            OR (coalesce(data->'author_id','null'::jsonb) NOT IN ('null'::jsonb,u::jsonb));

        -- Threads have active channel rows too. Webhook keys include a
        -- token, so match the stored ID without taking tokens from callers.
        CONTINUE WHEN NOT EXISTS (
            SELECT FROM public.fluxer_kv WHERE table_name = 'channels'
              AND row_key = c || chr(31) || 'false' AND row_data->'guild_id' = g::jsonb
              AND (expires_at IS NULL OR expires_at > now())
        ) OR NOT EXISTS (
            SELECT FROM public.fluxer_kv WHERE table_name = 'webhooks'
              AND row_data->'webhook_id' = data->'webhook_id'
              AND row_data->'guild_id' = g::jsonb
              AND row_data->'creator_id' = (prefix || bot || '"}')::jsonb
              AND (expires_at IS NULL OR expires_at > now())
        );

        message_id := pair.msg;
        outcome := CASE WHEN data->'author_id' = u::jsonb THEN 'already'
                        WHEN p_apply THEN 'given' ELSE 'eligible' END;
        IF p_apply THEN
            IF outcome = 'given' THEN
                UPDATE public.fluxer_kv SET row_data = row_data || jsonb_build_object('author_id', u::jsonb),
                    updated_at = now() WHERE table_name = 'messages' AND row_key = k;
            END IF;
            author_key := u || chr(31) || m;
            INSERT INTO public.fluxer_kv(table_name, partition_key, row_key, row_data, updated_at)
            VALUES ('messages_by_author_id_v2', author_key, author_key,
                jsonb_build_object('author_id', u::jsonb, 'channel_id', c::jsonb, 'message_id', m::jsonb), now())
            ON CONFLICT (table_name, row_key) DO NOTHING;
        END IF;
        RETURN NEXT;
    END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION bananafederation.give_messages_to_member(text, text, text[], text[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bananafederation.give_messages_to_member(text, text, text[], text[], boolean) TO :"bridge_role";

CREATE FUNCTION bananafederation.give_threads_to_member(
    p_guild text, p_user text, p_threads text[], p_apply boolean)
RETURNS TABLE(thread_id text, outcome text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '3s'
AS $$
DECLARE
    digits CONSTANT text := '^[0-9]{1,19}$';
    prefix CONSTANT text := '{"__fluxer_type":"bigint","value":"';
    g text := prefix || p_guild || '"}';
    u text := prefix || p_user || '"}';
    bot text;
    t text;
    k text;
    data jsonb;
BEGIN
    IF p_guild IS NULL OR p_user IS NULL OR p_guild !~ digits OR p_user !~ digits
       OR p_threads IS NULL OR cardinality(p_threads) > 500 OR p_apply IS NULL THEN
        RAISE EXCEPTION 'Invalid ownership request';
    END IF;
    IF p_guild::numeric > 9223372036854775807 OR p_user::numeric > 9223372036854775807 THEN
        RAISE EXCEPTION 'Invalid ownership request';
    END IF;
    IF p_apply THEN
        SELECT bot_id INTO bot FROM bananafederation.allowed_guilds WHERE guild_id = p_guild FOR SHARE;
    ELSE
        SELECT bot_id INTO bot FROM bananafederation.allowed_guilds WHERE guild_id = p_guild;
    END IF;
    IF NOT FOUND THEN RAISE EXCEPTION 'Guild not registered'; END IF;
    IF p_user = bot OR NOT EXISTS (
        SELECT FROM public.fluxer_kv
        WHERE table_name = 'users' AND row_key = u
          AND (expires_at IS NULL OR expires_at > now())
          AND coalesce(row_data->>'bot', 'false') = 'false'
          AND coalesce(row_data->>'system', 'false') = 'false'
    ) THEN RAISE EXCEPTION 'Invalid ownership target'; END IF;
    IF NOT EXISTS (
        SELECT FROM public.fluxer_kv WHERE table_name = 'guild_members'
          AND row_key = g || chr(31) || u AND (expires_at IS NULL OR expires_at > now())
    ) THEN RAISE EXCEPTION 'Invalid ownership target' USING ERRCODE = 'BF001'; END IF;

    -- Tables.ts Channels/Messages, PostgresKvQueryExecutor.rowKey/encodeValue,
    -- shard_impl.rs snowflake_to_bucket and message_row_key.
    FOR thread_id IN SELECT DISTINCT id FROM unnest(p_threads) ids(id) WHERE id ~ digits ORDER BY id LOOP
        CONTINUE WHEN thread_id::numeric > 9223372036854775807;
        t := prefix || thread_id || '"}';
        k := t || chr(31) || 'false';
        IF p_apply THEN
            SELECT row_data INTO data FROM public.fluxer_kv WHERE table_name='channels'
              AND row_key=k AND (expires_at IS NULL OR expires_at>now()) FOR UPDATE;
        ELSE
            SELECT row_data INTO data FROM public.fluxer_kv WHERE table_name='channels'
              AND row_key=k AND (expires_at IS NULL OR expires_at>now());
        END IF;
        CONTINUE WHEN NOT FOUND OR data->'channel_id' IS DISTINCT FROM t::jsonb
            OR data->'guild_id' IS DISTINCT FROM g::jsonb OR data->'type' IS DISTINCT FROM '11'::jsonb
            OR NOT EXISTS (
                SELECT FROM public.fluxer_kv WHERE table_name='channels'
                  AND row_key=prefix || (data->'parent_id'->>'value') || '"}' || chr(31) || 'false'
                  AND row_data->'channel_id'=data->'parent_id' AND row_data->'guild_id'=g::jsonb
                  AND row_data->'type' IN ('15'::jsonb,'16'::jsonb)
                  AND (expires_at IS NULL OR expires_at>now())
            );
        CONTINUE WHEN data->'owner_id' IS DISTINCT FROM (prefix || bot || '"}')::jsonb
                  AND data->'owner_id' IS DISTINCT FROM u::jsonb;
        CONTINUE WHEN NOT EXISTS (
            SELECT FROM public.fluxer_kv m JOIN public.fluxer_kv w
              ON w.table_name='webhooks' AND w.row_data->'webhook_id'=m.row_data->'webhook_id'
            WHERE m.table_name='messages'
              AND m.row_key=t || chr(31) || ((thread_id::bigint >> 22) / 864000000)::text || chr(31) || t
              AND m.row_data->'channel_id'=t::jsonb AND m.row_data->'message_id'=t::jsonb
              AND m.row_data->'author_id'=u::jsonb AND jsonb_typeof(m.row_data->'webhook_id')='object'
              AND w.row_data->'guild_id'=g::jsonb AND w.row_data->'creator_id'=(prefix || bot || '"}')::jsonb
              AND (m.expires_at IS NULL OR m.expires_at>now())
              AND (w.expires_at IS NULL OR w.expires_at>now())
        );
        outcome := CASE WHEN data->'owner_id'=u::jsonb THEN 'already'
                        WHEN p_apply THEN 'given' ELSE 'eligible' END;
        IF outcome='given' THEN
            UPDATE public.fluxer_kv SET row_data=row_data || jsonb_build_object('owner_id',u::jsonb),
                updated_at=now() WHERE table_name='channels' AND row_key=k;
        END IF;
        RETURN NEXT;
    END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION bananafederation.give_threads_to_member(text, text, text[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bananafederation.give_threads_to_member(text, text, text[], boolean) TO :"bridge_role";
\endif

\if :install_rotation
CREATE FUNCTION bananafederation.rotate_webhook_token(
    p_guild text, p_webhook text, p_current text, p_new text, p_apply boolean
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '3s'
AS $$
DECLARE
    prefix CONSTANT text := '{"__fluxer_type":"bigint","value":"';
    bot text;
    p text;
    old_key text;
    new_key text;
    candidate public.fluxer_kv%ROWTYPE;
    hook public.fluxer_kv%ROWTYPE;
    channel text;
    guild jsonb;
    already boolean;
    changed integer;
BEGIN
    IF (p_guild COLLATE "C" ~ '^[0-9]{1,19}$'
        AND p_webhook COLLATE "C" ~ '^[0-9]{1,19}$'
        AND p_current COLLATE "C" ~ '^[A-Za-z0-9]{64}$'
        AND p_new COLLATE "C" ~ '^[A-Za-z0-9]{64}$'
        AND p_current COLLATE "C" <> p_new AND p_apply IS NOT NULL) IS NOT TRUE THEN
        RAISE EXCEPTION 'Invalid rotation arguments';
    END IF;
    IF p_guild::numeric > 9223372036854775807 OR p_webhook::numeric > 9223372036854775807 THEN
        RAISE EXCEPTION 'Invalid rotation arguments';
    END IF;
    SELECT bot_id INTO bot FROM bananafederation.allowed_guilds WHERE guild_id = p_guild;
    IF NOT FOUND THEN RAISE EXCEPTION 'Guild not registered'; END IF;

    guild := (prefix || p_guild || '"}')::jsonb;
    p := prefix || p_webhook || '"}';
    old_key := p || chr(31) || '"' || p_current || '"';
    new_key := p || chr(31) || '"' || p_new || '"';
    -- PostgresKvQueryExecutor.ts: VALUE_SEPARATOR and KEY_RANGE_UPPER (space).
    -- Never use STRICT here: print_strict_params can include key material.
    IF p_apply THEN
        -- A fresh connection can wait out a timed-out writer before probing.
        PERFORM pg_advisory_xact_lock(p_webhook::bigint);
    END IF;
    FOR candidate IN EXECUTE
        'SELECT * FROM public.fluxer_kv WHERE table_name = ''webhooks''
            AND row_key COLLATE "C" >= $1 AND row_key COLLATE "C" < $2 LIMIT 2'
        || CASE WHEN p_apply THEN ' FOR UPDATE' ELSE '' END
        USING p || chr(31), p || ' '
    LOOP
        IF hook.row_key IS NOT NULL THEN
            RAISE EXCEPTION SQLSTATE 'BF011' USING MESSAGE = 'Ambiguous webhook';
        END IF;
        hook := candidate;
    END LOOP;
    IF hook.row_key IS NULL THEN RAISE EXCEPTION SQLSTATE 'BF010' USING MESSAGE = 'Webhook unavailable'; END IF;
    already := hook.row_key COLLATE "C" = new_key;
    channel := hook.row_data->'channel_id'->>'value';
    IF NOT already AND hook.row_key COLLATE "C" <> old_key THEN
        RAISE EXCEPTION SQLSTATE 'BF010' USING MESSAGE = 'Webhook unavailable';
    END IF;
    IF (hook.row_data->'webhook_id' = p::jsonb
        AND hook.row_data->'webhook_token' = to_jsonb(CASE WHEN already THEN p_new ELSE p_current END)
        AND hook.row_data->'type' = '1'::jsonb
        AND hook.row_data->'guild_id' = guild
        AND hook.row_data->'creator_id' = (prefix || bot || '"}')::jsonb
        AND channel COLLATE "C" ~ '^(0|[1-9][0-9]{0,18})$'
        AND hook.row_data->'channel_id' = jsonb_build_object('__fluxer_type','bigint','value',channel)
        AND EXISTS (SELECT FROM public.fluxer_kv WHERE table_name = 'channels'
            AND row_key = prefix || channel || '"}' || chr(31) || 'false'
            AND row_data->'channel_id' = hook.row_data->'channel_id'
            AND row_data->'soft_deleted' = 'false'::jsonb AND row_data->'guild_id' = guild
            AND (expires_at IS NULL OR expires_at > now()))
        AND hook.partition_key = hook.row_key AND hook.expires_at IS NULL AND hook.sort_id IS NULL
    ) IS NOT TRUE THEN
        RAISE EXCEPTION SQLSTATE 'BF010' USING MESSAGE = 'Webhook unavailable';
    END IF;
    IF already THEN RETURN 'already'; END IF;
    IF NOT p_apply THEN RETURN 'would_rotate'; END IF;
    UPDATE public.fluxer_kv SET row_key = new_key, partition_key = new_key,
        row_data = row_data || jsonb_build_object('webhook_token', p_new), updated_at = now()
        WHERE table_name = 'webhooks' AND row_key = old_key;
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed <> 1 THEN RAISE EXCEPTION SQLSTATE 'BF010' USING MESSAGE = 'Webhook unavailable'; END IF;
    RETURN 'rotated';
EXCEPTION
    WHEN unique_violation OR SQLSTATE 'BF011' THEN
        RAISE EXCEPTION SQLSTATE 'BF011' USING MESSAGE = 'Ambiguous webhook';
    WHEN SQLSTATE 'BF010' THEN
        RAISE EXCEPTION SQLSTATE 'BF010' USING MESSAGE = 'Webhook unavailable';
    WHEN raise_exception THEN
        IF SQLERRM = 'Invalid rotation arguments' THEN RAISE EXCEPTION 'Invalid rotation arguments'; END IF;
        IF SQLERRM = 'Guild not registered' THEN RAISE EXCEPTION 'Guild not registered'; END IF;
        RAISE EXCEPTION 'Rotation failed';
    WHEN OTHERS THEN
        RAISE EXCEPTION USING ERRCODE = SQLSTATE, MESSAGE = 'Rotation failed';
END;
$$;
REVOKE ALL ON FUNCTION bananafederation.rotate_webhook_token(text,text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bananafederation.rotate_webhook_token(text,text,text,text,boolean) TO :"bridge_role";
\endif

COMMIT;
