import { QueryTypes, type Sequelize } from 'sequelize';
import { TABLES as T } from '../../addons/db/schema';
import { HISTORY_ROUTE_LINKS } from '../../history/route';
import { MAX_ATTEMPTS, validMessageId } from '../../services/relayAttempt';
import {
    PAGE_SIZE,
    type Evidence,
    type Inventory,
    type Route,
    type Scope,
} from './types';

type Row = Record<string, unknown>;
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

// Select exact pairs. A historical thread receipt from a different mapping
// must not be treated as evidence about today's route.
const routes = {
    channel: `SELECT c."guildLinkId",c.id AS binding,c."discordWebhookId",c."fluxerWebhookId"
        FROM channel_links c WHERE c."discordChannelId"=$channel AND c."fluxerChannelId"=$target`,
    thread: `SELECT m."guildLinkId",m.id AS binding,c."discordWebhookId",c."fluxerWebhookId"
        FROM ${T.objectMap} m
        LEFT JOIN ${T.archiveChannels} a ON a."channelId"=m."discordId" AND a.kind='thread'
        LEFT JOIN channel_links c ON c."discordChannelId"=a."parentId" AND c."guildLinkId"=m."guildLinkId"
        WHERE m.kind='thread' AND m.state='active' AND m."discordId"=$channel AND m."fluxerId"=$target`,
    history: `SELECT "guildLinkId",NULL::uuid AS binding,NULL::text AS "discordWebhookId",NULL::text AS "fluxerWebhookId"
        FROM (${HISTORY_ROUTE_LINKS}) AS owners`,
};

function optionalId(value: unknown) {
    if (value !== null && !validMessageId(value))
        throw new Error('Invalid copy ID');
    return value;
}

export async function resolveRoute(db: Sequelize, s: Scope): Promise<Route> {
    if (
        db.getDialect() !== 'postgres' ||
        !Object.prototype.hasOwnProperty.call(routes, s.kind) ||
        !validMessageId(s.discord) ||
        !validMessageId(s.fluxer) ||
        (s.after !== null && !validMessageId(s.after))
    )
        throw new Error('Invalid scope');
    const rows = await db.query<Route>(
        `SELECT g.id AS "guildLink", r.binding,g."discordGuildId" AS "discordGuild",g."fluxerGuildId" AS "fluxerGuild",
         r."discordWebhookId" AS "discordHook",r."fluxerWebhookId" AS "fluxerHook"
         FROM (${routes[s.kind]}) r JOIN guild_links g ON g.id=r."guildLinkId" LIMIT 2`,
        {
            bind: { channel: s.discord, target: s.fluxer },
            type: QueryTypes.SELECT,
        }
    );
    const row = rows[0];
    if (
        rows.length !== 1 ||
        typeof row.guildLink !== 'string' ||
        !UUID.test(row.guildLink) ||
        !validMessageId(row.discordGuild) ||
        !validMessageId(row.fluxerGuild) ||
        (s.kind !== 'history' &&
            (typeof row.binding !== 'string' || !UUID.test(row.binding)))
    )
        throw new Error('Missing or ambiguous copy route');
    optionalId(row.discordHook);
    optionalId(row.fluxerHook);
    return row;
}

// Do not read queue payloads, errors, webhook tokens or account profiles.
const links = {
    channel: `SELECT "discordMessageId" AS id,"fluxerMessageId" AS copy FROM message_links
        WHERE "channelLinkId"=$binding AND "guildLinkId"=$link`,
    thread: `SELECT "discordMessageId" AS id,"fluxerMessageId" AS copy FROM ${T.threadMessages}
        WHERE "discordThreadId"=$discord AND "fluxerThreadId"=$fluxer AND "guildLinkId"=$link`,
    history: `SELECT h."discordMessageId" AS id,h."fluxerMessageId" AS copy,h."webhookId",h."contentHash",
             h."createdAt" AS imported,h."discordAuthorId" AS author,
             CASE WHEN h."fluxerMessageId" IS NULL THEN to_jsonb(h)->'deliveryOutcome'->'outcome' END AS outcome FROM ${T.historyMessages} h
             JOIN ${T.historyJobs} j ON h."jobId"=j.id
             WHERE j."discordId"=$discord AND h."fluxerTargetId"=$fluxer AND j."guildLinkId"=$link`,
};

const attempts = {
    channel: `SELECT "sourceMessageId" AS id,"deliveredMessageId" AS receipt,
             CASE WHEN uncertain THEN 'in_flight' WHEN "deliveredMessageId" IS NOT NULL THEN 'receipt'
              WHEN "retryCount">=${MAX_ATTEMPTS} THEN 'terminal' ELSE 'pending' END AS state
             FROM queued_messages WHERE "channelLinkId"=$binding AND direction='discord_to_fluxer'`,
    thread: `SELECT "messageId" AS id,"receiptId" AS receipt,
            CASE WHEN "mapId"<>$binding THEN 'conflict' WHEN "receiptId" IS NULL THEN 'unknown' ELSE 'receipt' END AS state
            FROM ${T.threadDeliveries} WHERE "discordId"=$discord AND "fluxerId"=$fluxer AND "guildLinkId"=$link AND side='discord'`,
    history: `SELECT NULL::text AS id,NULL::text AS receipt,NULL::text AS state WHERE false`,
};

// Project only comparison fields. Keep signed CDN URLs and message JSON out
// of the process. Fail closed on malformed arrays or mismatched identities.
const source = `CASE WHEN a."messageId" IS NULL THEN NULL ELSE jsonb_build_object(
    'id',a.raw->'id','channel',a.raw->'channel_id','authorMatches',a.raw->'author'->>'id'=a."authorId",
    'webhook',a.raw->'webhook_id') || CASE WHEN $details::boolean AND COALESCE(l.copy,h.receipt) IS NOT NULL THEN jsonb_build_object(
    'type',a.raw->'type',
    'content',CASE WHEN length(a.raw->>'content')<=16000 THEN a.raw->'content' END,
    'complex',a.raw->>'poll' IS NOT NULL OR a.raw->>'message_snapshots' IS NOT NULL,
    'stickers',COALESCE(a.raw->'sticker_items','[]'::jsonb)<>'[]'::jsonb,
    'attachments',CASE WHEN jsonb_typeof(a.raw->'attachments')='array' THEN
        CASE WHEN jsonb_array_length(a.raw->'attachments')<=10 THEN
            COALESCE((SELECT jsonb_agg(jsonb_build_object('filename',f->'filename','size',f->'size'))
                     FROM jsonb_array_elements(a.raw->'attachments') f),'[]'::jsonb)
        END END) ELSE jsonb_build_object('metadata',true) END END`;

function query(kind: Scope['kind']) {
    const history = kind === 'history';
    const extra = history
        ? ''
        : `UNION (SELECT "messageId" FROM ${T.archiveMessages}
            WHERE "channelId"=$discord AND "guildId"=$guild AND "messageId">$after
            ORDER BY "messageId" LIMIT ${PAGE_SIZE + 1})`;
    const privacy = history ? 'OR o."discordUserId"=l.author' : '';
    const conflict = history
        ? 'l.author<>a."authorId"'
        : `EXISTS(
      SELECT 1 FROM mapped other WHERE other.id<>p.id AND other.copy=h.receipt
    ) OR EXISTS(
      SELECT 1 FROM held other WHERE other.id<>p.id AND other.receipt=COALESCE(l.copy,h.receipt)
    )`;
    const metadata = history
        ? `l."webhookId" AS hook,CASE WHEN $details::boolean AND NOT guard.hidden THEN l."contentHash" END AS hash,
        COALESCE(a."editedAt">l.imported,false) AS edited,
        CASE WHEN NOT guard.hidden AND l.outcome->>'messageId' IS NOT NULL THEN 'receipt'
             WHEN NOT guard.hidden AND l.outcome->>'rejection' IS NOT NULL THEN 'rejection' END AS evidence`
        : 'NULL AS hook,NULL AS hash,false AS edited';
    return `WITH mapped AS NOT MATERIALIZED (${links[kind]}), held AS NOT MATERIALIZED (${attempts[kind]}),
      ids AS ((SELECT id FROM mapped WHERE id>$after ORDER BY id LIMIT ${PAGE_SIZE + 1})
        UNION (SELECT id FROM held WHERE id>$after ORDER BY id LIMIT ${PAGE_SIZE + 1}) ${extra}),
      page AS (SELECT id FROM ids ORDER BY id LIMIT ${PAGE_SIZE + 1})
      SELECT p.id,l.copy,h.receipt,CASE WHEN ${conflict} THEN 'conflict' ELSE h.state END AS state,${metadata},guard.hidden,
        CASE WHEN NOT guard.hidden THEN ${source} END AS source
      FROM page p LEFT JOIN mapped l USING(id) LEFT JOIN held h USING(id)
      LEFT JOIN ${T.archiveMessages} a ON a."messageId"=p.id AND a."guildId"=$guild AND a."channelId"=$discord
      CROSS JOIN LATERAL (SELECT COALESCE(a.redacted,false) OR EXISTS(
        SELECT 1 FROM ${T.historyOptOuts} o WHERE o."discordUserId"=a."authorId" ${privacy}) AS hidden) guard
      ORDER BY p.id LIMIT ${PAGE_SIZE + 1}`;
}

function delivery(row: Row, kind: Scope['kind']): Evidence['delivery'] {
    const { state, copy, receipt } = row;
    if (state === null)
        return copy ? 'mapped' : kind === 'history' ? 'unknown' : 'unmapped';
    if (
        state === 'conflict' ||
        (copy && copy !== receipt) ||
        ((state === 'unknown' || state === 'in_flight') && receipt)
    )
        return 'conflict';
    if (state === 'receipt' && receipt) return 'receipt';
    if (
        (state === 'unknown' ||
            state === 'in_flight' ||
            state === 'terminal' ||
            state === 'pending') &&
        !receipt
    )
        return state;
    throw new Error('Invalid delivery state');
}

function parse(row: Row, route: Route, kind: Scope['kind']): Evidence {
    if (
        !validMessageId(row.id) ||
        typeof row.hidden !== 'boolean' ||
        typeof row.edited !== 'boolean' ||
        (row.hash !== null &&
            (typeof row.hash !== 'string' || !/^[a-f0-9]{64}$/.test(row.hash)))
    )
        throw new Error('Invalid copy metadata');
    const copy = optionalId(row.copy);
    const receipt = optionalId(row.receipt);
    return {
        sourceId: row.id,
        destinationId: copy ?? receipt,
        ...(copy && receipt && copy !== receipt
            ? { conflictingReceipt: receipt }
            : {}),
        delivery: delivery(row, kind),
        ...(row.evidence === 'receipt' || row.evidence === 'rejection'
            ? { evidence: row.evidence }
            : {}),
        hook: kind === 'history' ? optionalId(row.hook) : route.fluxerHook,
        hash: row.hash,
        protected: row.hidden,
        editedAfterImport: row.edited,
        source: row.source,
    };
}

export async function inventory(
    db: Sequelize,
    s: Scope,
    mode: 'metadata' | 'comparison' = 'metadata'
): Promise<Inventory> {
    if (mode !== 'metadata' && mode !== 'comparison')
        throw new Error('Invalid inventory mode');
    const route = await resolveRoute(db, s);
    const rows = await db.query<Row>(query(s.kind), {
        bind: {
            discord: s.discord,
            fluxer: s.fluxer,
            binding: route.binding,
            link: route.guildLink,
            guild: route.discordGuild,
            after: s.after ?? '',
            details: mode === 'comparison',
        },
        type: QueryTypes.SELECT,
    });
    const entries = rows
        .slice(0, PAGE_SIZE)
        .map((row) => parse(row, route, s.kind));
    if (new Set(rows.map((row) => row.id)).size !== rows.length)
        throw new Error('Duplicate source evidence');
    return {
        route,
        entries,
        next: rows.length > PAGE_SIZE ? entries[PAGE_SIZE - 1].sourceId : null,
    };
}
