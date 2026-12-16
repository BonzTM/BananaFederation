import { QueryTypes, type Sequelize } from 'sequelize';
import { TABLES as T } from '../../addons/db/schema';
import { validMessageId } from '../../services/relayAttempt';
import { resolveRoute } from './store';
import {
    argumentsForReview,
    PAGE_SIZE,
    type Scope,
    type Route,
    type ReadResult,
} from './types';

interface Observation {
    id: string;
    hook: string | null;
}

export function scanArguments(args: readonly string[]) {
    const [kind, discord, fluxer, ...options] = args;
    if (
        options.pop() !== '--fetch' ||
        (options.length &&
            (options.length !== 2 ||
                options[0] !== '--before' ||
                !validMessageId(options[1])))
    )
        throw new Error(
            'Scan needs an explicit fetch and optional Fluxer cursor'
        );
    const { scope } = argumentsForReview([kind, discord, fluxer]);
    return { scope, before: options[1] ?? null };
}

// Use the destination cursor independently of the local archive and links.
// Never retain message text, authors, filenames or URLs in the projection.
function observations(
    raw: unknown,
    scope: Scope,
    route: Route,
    before: string | null
) {
    if (!Array.isArray(raw) || raw.length > PAGE_SIZE) return null;
    const page: Observation[] = [];
    const seen = new Set<string>();
    for (const value of raw) {
        const row = value as Record<string, unknown> | null;
        if (
            !row ||
            !validMessageId(row.id) ||
            seen.has(row.id) ||
            row.channel_id !== scope.fluxer ||
            (row.guild_id != null && row.guild_id !== route.fluxerGuild) ||
            (row.webhook_id != null && !validMessageId(row.webhook_id)) ||
            (before !== null && BigInt(row.id) >= BigInt(before))
        )
            return null;
        seen.add(row.id);
        page.push({ id: row.id, hook: row.webhook_id ?? null });
    }
    return page.sort((a, b) => (BigInt(a.id) > BigInt(b.id) ? -1 : 1));
}

async function hooks(db: Sequelize, s: Scope, r: Route): Promise<Set<string>> {
    if (s.kind !== 'history') {
        if (!r.fluxerHook) throw new Error('Missing destination webhook');
        return new Set([r.fluxerHook]);
    }
    // Include reservations without receipts. A job may have rotated hooks.
    const rows = await db.query<{ hook: unknown }>(
        `SELECT DISTINCT h."webhookId" AS hook FROM ${T.historyMessages} h
         JOIN ${T.historyJobs} j ON j.id=h."jobId"
         WHERE j."guildLinkId"=$1 AND j."discordId"=$2 AND h."fluxerTargetId"=$3
         LIMIT 101`,
        { bind: [r.guildLink, s.discord, s.fluxer], type: QueryTypes.SELECT }
    );
    if (!rows.length || rows.length > 100)
        throw new Error('Invalid webhook set');
    return new Set(
        rows.map(({ hook }) => {
            if (!validMessageId(hook)) throw new Error('Invalid webhook');
            return hook;
        })
    );
}

// Live and gap imports may share a webhook. Look across delivery paths
// before labeling a post unrecorded. A stale binding cannot clear a finding.
const claims = `WITH observed AS (
  SELECT id,hook FROM unnest($ids::text[], $hooks::text[]) AS page(id,hook)
), evidence AS (
  SELECT m."fluxerMessageId" AS id, 'channel' AS kind,
    m."guildLinkId"=$link AND c."guildLinkId"=$link AND c."discordChannelId"=$discord
    AND c."fluxerChannelId"=$fluxer AND c."fluxerWebhookId"=o.hook
    AND NOT EXISTS (SELECT 1 FROM queued_messages q WHERE q.direction='discord_to_fluxer'
        AND q."sourceMessageId"=m."discordMessageId") AS aligned
  FROM message_links m JOIN observed o ON m."fluxerMessageId"=o.id
  JOIN channel_links c ON m."channelLinkId"=c.id
  UNION ALL
  SELECT m."fluxerMessageId",'thread',m."guildLinkId"=$link
    AND m."discordThreadId"=$discord AND m."fluxerThreadId"=$fluxer
    AND NOT EXISTS (SELECT 1 FROM ${T.threadDeliveries} d WHERE d.side='discord' AND d."messageId"=m."discordMessageId")
  FROM ${T.threadMessages} m JOIN observed o ON m."fluxerMessageId"=o.id
  UNION ALL
  SELECT h."fluxerMessageId",'history',j."guildLinkId"=$link AND j."discordId"=$discord
    AND h."fluxerTargetId"=$fluxer AND h."webhookId"=o.hook
  FROM ${T.historyMessages} h JOIN observed o ON h."fluxerMessageId"=o.id
  JOIN ${T.historyJobs} j ON h."jobId"=j.id
  UNION ALL
  SELECT o.id,'receipt',j."guildLinkId"=$link AND j."discordId"=$discord
    AND h."fluxerTargetId"=$fluxer AND h."webhookId"=o.hook
  FROM ${T.historyMessages} h JOIN observed o
    ON to_jsonb(h)->'deliveryOutcome'->'outcome'->>'messageId'=o.id
  JOIN ${T.historyJobs} j ON h."jobId"=j.id WHERE h."fluxerMessageId" IS NULL
  UNION ALL
  SELECT q."deliveredMessageId",'receipt',NOT q.uncertain AND c."guildLinkId"=$link
    AND c."discordChannelId"=$discord AND c."fluxerChannelId"=$fluxer AND c."fluxerWebhookId"=o.hook
    AND NOT EXISTS (SELECT 1 FROM message_links m WHERE m."discordMessageId"=q."sourceMessageId")
  FROM queued_messages q JOIN observed o ON q."deliveredMessageId"=o.id
  LEFT JOIN channel_links c ON q."channelLinkId"=c.id WHERE q.direction='discord_to_fluxer'
  UNION ALL
  SELECT d."receiptId",'receipt',d."guildLinkId"=$link AND d."discordId"=$discord
    AND d."fluxerId"=$fluxer AND EXISTS (SELECT 1 FROM ${T.objectMap} m
      WHERE m.id=d."mapId" AND m.kind='thread' AND m.state='active'
      AND m."guildLinkId"=$link AND m."discordId"=$discord AND m."fluxerId"=$fluxer)
    AND NOT EXISTS (SELECT 1 FROM ${T.threadMessages} m WHERE m."discordMessageId"=d."messageId")
  FROM ${T.threadDeliveries} d JOIN observed o ON d."receiptId"=o.id WHERE d.side='discord'
)
SELECT o.id, CASE WHEN count(e.kind)=0 THEN 'unrecorded'
  WHEN count(e.kind)=1 AND bool_and(e.aligned) THEN min(e.kind)
  ELSE 'conflict' END AS status
FROM observed o LEFT JOIN evidence e USING(id) GROUP BY o.id LIMIT ${PAGE_SIZE}`;

const statuses = [
    'channel',
    'thread',
    'history',
    'receipt',
    'conflict',
    'unrecorded',
] as const;
type Status = (typeof statuses)[number];

async function classify(
    db: Sequelize,
    s: Scope,
    r: Route,
    items: Observation[]
) {
    if (!items.length) return [];
    const rows = await db.query<{ id: string; status: Status }>(claims, {
        bind: {
            link: r.guildLink,
            discord: s.discord,
            fluxer: s.fluxer,
            ids: items.map((o) => o.id),
            hooks: items.map((o) => o.hook),
        },
        type: QueryTypes.SELECT,
    });
    const byId = new Map(rows.map((row) => [row.id, row.status]));
    if (rows.length !== items.length)
        throw new Error('Incomplete destination evidence');
    return items.map(({ id }) => {
        const status = byId.get(id);
        if (!status || !statuses.includes(status))
            throw new Error('Invalid destination evidence');
        return { fluxerId: id, status };
    });
}

type ReadPage = (channel: string, before: string | null) => Promise<ReadResult>;

export async function scanDestination(
    db: Sequelize,
    s: Scope,
    before: string | null,
    read: ReadPage
) {
    if (s.after !== null || (before !== null && !validMessageId(before)))
        throw new Error('Invalid destination cursor');
    const route = await resolveRoute(db, s);
    const allowed = await hooks(db, s, route);
    const result = await read(s.fluxer, before);
    const base = {
        mode: 'scan',
        scope: { kind: s.kind, discord: s.discord, fluxer: s.fluxer, before },
    };
    const page =
        result.status === 'found'
            ? observations(result.message, s, route, before)
            : null;
    if (!page)
        return {
            ...base,
            complete: false,
            status: result.status === 'found' ? 'invalid' : result.status,
            entries: [],
            next: before,
            findings: null,
        };
    const candidates = page.filter((o) => o.hook && allowed.has(o.hook));
    const entries = await classify(db, s, route, candidates);
    const findings = entries.filter(
        (e) =>
            e.status === 'receipt' ||
            e.status === 'conflict' ||
            e.status === 'unrecorded'
    ).length;
    return {
        ...base,
        complete: true,
        scanned: page.length,
        other: page.length - entries.length,
        entries,
        findings,
        next: page[page.length - 1]?.id ?? null,
    };
}
