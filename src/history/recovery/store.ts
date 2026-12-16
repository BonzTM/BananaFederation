import { isDeepStrictEqual } from 'node:util';
import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import { TABLES as T } from '../../addons/db/schema';
import { HISTORY_LOCK_KEY, LEADER_LOCK_KEY } from '../../guild-sync/store';
import type { LinkedGuild } from '../../guild-sync/cycle';
import { validMessageId } from '../../services/relayAttempt';
import { HISTORY_ROUTE_LINKS } from '../route';
import { validOutcome, type Attempt, type Outcome } from './outcome';

export interface RecoveryScope {
    operator: string;
    guild: string;
    channel: string;
    target: string;
}
export interface Request {
    scope: RecoveryScope;
    link: LinkedGuild;
    admin: string;
    message: string;
}
export interface Hold {
    attempt: Attempt;
    outcome: Outcome;
    kind: 'thread' | 'channel';
    generation: string;
    parent: string | null;
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
type Row = Record<string, unknown>;

function parseHold(row: Row, req: Request): Hold {
    const proof = row.proof as { attempt?: Attempt; outcome?: unknown } | null;
    const a = proof?.attempt;
    if (
        !a ||
        !validOutcome(proof?.outcome) ||
        typeof a.id !== 'string' ||
        !uuid.test(a.id) ||
        a.id !== row.id ||
        a.source !== req.message ||
        a.job !== row.job ||
        a.link !== req.link.id ||
        a.channel !== req.scope.channel ||
        a.target !== req.scope.target ||
        !validMessageId(a.author) ||
        a.author !== row.author ||
        !validMessageId(a.hook) ||
        a.hook !== row.hook ||
        !Number.isSafeInteger(a.revision) ||
        !a.revision ||
        a.revision < 1 ||
        (row.kind !== 'thread' && row.kind !== 'channel') ||
        (row.parent !== null && !validMessageId(row.parent)) ||
        typeof row.generation !== 'string' ||
        !row.generation
    )
        throw new Error('Unverified delivery evidence');
    return {
        attempt: a,
        outcome: proof.outcome,
        kind: row.kind,
        parent: row.parent,
        generation: row.generation,
    };
}

// Shared by preview and commit. The approved route must still be active,
// the source eligible, and the exact webhook still authorized for this job.
const selection = `SELECT h."deliveryOutcome" AS proof,h."attemptId" AS id,h."jobId" AS job,
    h."discordAuthorId" AS author,h."webhookId" AS hook,j.kind,j."parentDiscordId" AS parent,
    concat_ws('/',h.xmin,j.xmin,g.xmin,s.xmin,m.id,m.xmin,c.id,c.xmin) AS generation
  FROM ${T.historyMessages} h
  JOIN ${T.historyJobs} j ON j.id=h."jobId"
  JOIN guild_links g ON g.id=j."guildLinkId"
  JOIN ${T.settings} s ON s."guildLinkId"=g.id
  JOIN ${T.objectMap} m ON m."guildLinkId"=g.id AND m.kind=j.kind AND m.state='active'
      AND m."discordId"=j."discordId" AND m."fluxerId"=j."fluxerId"
  LEFT JOIN channel_links c ON c."guildLinkId"=g.id AND c."discordChannelId"=
      CASE WHEN j.kind='thread' THEN j."parentDiscordId" ELSE j."discordId" END
  WHERE h."discordMessageId"=$message AND h."fluxerMessageId" IS NULL
    AND h."deliveryOutcome" IS NOT NULL AND j.status='failed'
    AND g.id=$link AND g."discordGuildId"=$guild AND g."fluxerGuildId"=$remote
    AND s.mode='apply' AND s.direction='discord-to-fluxer' AND NOT s."killSwitch"
    AND s."adminChannelId"=$admin AND j."discordId"=$channel
    AND h."fluxerTargetId"=$target AND coalesce(j."archiveThreadId",j."fluxerId")=$target
    AND h."inThread"=(j.kind='thread' OR j."archiveThreadId" IS NOT NULL)
    AND (c.id IS NULL OR j.kind='thread' OR c."fluxerChannelId"=j."fluxerId")
    AND ((j.kind='channel' AND h."webhookId"=j."importWebhookId")
        OR (j."archiveThreadId" IS NULL AND h."webhookId"=c."fluxerWebhookId"))
    AND NOT EXISTS (SELECT 1 FROM (${HISTORY_ROUTE_LINKS}) AS owners WHERE owners."guildLinkId"<>$link)
    AND NOT EXISTS (SELECT 1 FROM channel_links WHERE "discordChannelId"=$admin)
    AND NOT EXISTS (SELECT 1 FROM ${T.historyOptOuts} WHERE "discordUserId"=h."discordAuthorId")
    AND NOT EXISTS (SELECT 1 FROM ${T.archiveMessages} a WHERE a."messageId"=$message
        AND (a.redacted OR a."authorId"<>h."discordAuthorId" OR a."channelId"<>$channel OR a."guildId"<>$guild))
  LIMIT 2`;

const conflicts = `SELECT 1 WHERE
    EXISTS (SELECT 1 FROM message_links WHERE "discordMessageId"=$source OR "fluxerMessageId"=$dest)
 OR EXISTS (SELECT 1 FROM ${T.threadMessages} WHERE "discordMessageId"=$source OR "fluxerMessageId"=$dest)
 OR EXISTS (SELECT 1 FROM ${T.historyMessages} WHERE "fluxerMessageId"=$dest
    OR ("fluxerMessageId" IS NULL AND "discordMessageId"<>$source AND "deliveryOutcome"->'outcome'->>'messageId'=$dest))
 OR EXISTS (SELECT 1 FROM queued_messages WHERE
    (direction='discord_to_fluxer' AND ("sourceMessageId"=$source OR "deliveredMessageId"=$dest)) OR
    (direction='fluxer_to_discord' AND ("sourceMessageId"=$dest OR "deliveredMessageId"=$source)))
 OR EXISTS (SELECT 1 FROM ${T.threadDeliveries} WHERE
    (side='discord' AND ("messageId"=$source OR "receiptId"=$dest)) OR
    (side='fluxer' AND ("messageId"=$dest OR "receiptId"=$source)))`;

function checkedScope(db: Sequelize, req: Request) {
    const { scope, link, admin, message } = req;
    if (
        db.getDialect() !== 'postgres' ||
        !uuid.test(link.id) ||
        link.discordGuildId !== scope.guild ||
        ![
            admin,
            message,
            scope.channel,
            scope.target,
            scope.operator,
            scope.guild,
            link.fluxerGuildId,
        ].every(validMessageId) ||
        admin === scope.channel
    )
        throw new Error('Invalid delivery scope');
    return {
        ...scope,
        link: link.id,
        remote: link.fluxerGuildId,
        admin,
        message,
    };
}

export async function inspectHold(
    db: Sequelize,
    req: Request,
    transaction?: Transaction
) {
    const bind = checkedScope(db, req);
    const opts = { type: QueryTypes.SELECT as const, transaction };
    // A SELECT FOR UPDATE by another client can coexist with the table
    // fence. Refuse the busy reservation before attempting a mutation.
    const sql = transaction ? selection + ' FOR UPDATE OF h NOWAIT' : selection;
    const rows = await db.query<Row>(sql, { ...opts, bind });
    if (rows.length !== 1) throw new Error('No eligible hold');
    const hold = parseHold(rows[0], req);
    const dest = 'messageId' in hold.outcome ? hold.outcome.messageId : null;
    const claims = await db.query(conflicts, {
        ...opts,
        bind: { source: bind.message, dest },
    });
    if (claims.length) throw new Error('Conflicting delivery');
    return hold;
}

async function fence(db: Sequelize, transaction: Transaction) {
    const [locks] = await db.query<{ sync: boolean; history: boolean }>(
        'SELECT pg_try_advisory_xact_lock($1) AS sync, pg_try_advisory_xact_lock($2) AS history',
        {
            transaction,
            bind: [LEADER_LOCK_KEY, HISTORY_LOCK_KEY],
            type: QueryTypes.SELECT,
        }
    );
    if (locks?.sync !== true || locks.history !== true)
        throw new Error('Writer active');
    // Check that the audit insert can acquire its table lock before
    // fencing relay traffic. Other audit appends can still proceed.
    await db.query(`LOCK TABLE ${T.auditLog} IN ROW EXCLUSIVE MODE NOWAIT`, {
        transaction,
    });
    // Includes absence checks (consent and claims). NOWAIT gives regular
    // writers priority. No provider requests inside this short transaction.
    await db.query(
        `LOCK TABLE guild_links, channel_links, message_links, queued_messages,
        ${T.historyOptOuts},${T.archiveMessages},${T.threadMessages},${T.threadDeliveries},
        ${T.objectMap},${T.settings},${T.historyJobs},${T.historyMessages}
        IN SHARE ROW EXCLUSIVE MODE NOWAIT`,
        { transaction }
    );
}

async function resolve(db: Sequelize, transaction: Transaction, hold: Hold) {
    const { attempt: a, outcome } = hold;
    const filter = `WHERE "discordMessageId"=$1 AND "attemptId"=$2 AND "fluxerMessageId" IS NULL
        AND "deliveryOutcome" IS NOT NULL RETURNING "discordMessageId"`;
    const confirmed = 'messageId' in outcome;
    const sql = confirmed
        ? `UPDATE ${T.historyMessages} SET "fluxerMessageId"=$3,"contentHash"=$4,
        "attemptId"=NULL,"deliveryOutcome"=NULL ${filter}`
        : `DELETE FROM ${T.historyMessages} ${filter}`;
    const bind = [a.source, a.id];
    if (confirmed) bind.push(outcome.messageId, outcome.hash);
    const rows = await db.query(sql, {
        bind,
        type: QueryTypes.SELECT,
        transaction,
    });
    if (rows.length !== 1) throw new Error('Stale hold');
}

async function audit(
    db: Sequelize,
    transaction: Transaction,
    hold: Hold,
    operator: string
) {
    const { attempt: a, outcome } = hold;
    const receipt = 'messageId' in outcome;
    const detail = {
        operator,
        attempt: a.id,
        job: a.job,
        channel: a.channel,
        target: a.target,
        webhook: a.hook,
        rejection: receipt ? null : outcome.rejection,
    };
    const rows = await db.query(
        `INSERT INTO ${T.auditLog}
        ("guildLinkId",op,kind,"sourceId","destId",after,result,at)
        VALUES ($1,$2,$3,$4,$5,$6::jsonb,'applied',clock_timestamp()) RETURNING id`,
        {
            transaction,
            type: QueryTypes.SELECT,
            bind: [
                a.link,
                receipt ? 'history-confirm' : 'history-release',
                hold.kind,
                a.source,
                receipt ? outcome.messageId : null,
                JSON.stringify(detail),
            ],
        }
    );
    if (rows.length !== 1) throw new Error('Missing resolution audit');
}

export async function commitHold(
    db: Sequelize,
    req: Request,
    expected: Hold,
    allowed: () => boolean
) {
    await db.transaction(async (transaction) => {
        await db.query("SET LOCAL statement_timeout = '3s'", { transaction });
        await fence(db, transaction);
        const current = await inspectHold(db, req, transaction);
        if (!allowed() || !isDeepStrictEqual(current, expected))
            throw new Error('Delivery changed');
        await resolve(db, transaction, current);
        await audit(db, transaction, current, req.scope.operator);
        if (!allowed()) throw new Error('Authorization expired');
    });
}
