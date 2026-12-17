import { MIGRATIONS_TABLE, TABLES } from '../addons/db/schema';
import { QueryTypes, type Sequelize } from 'sequelize';
import { MAX_ATTEMPTS, validMessageId } from '../services/relayAttempt';

const PAGE = 100;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function reviewCursor(args: readonly string[]) {
    if (!args.length) return null;
    if (args.length !== 2 || args[0] !== '--after' || !UUID.test(args[1]))
        throw new Error('Expected --after followed by a queue UUID');
    return args[1];
}

// Also works before the recovery migration. Never pick a winning duplicate.
export async function queuePreflight(db: Sequelize) {
    const [counts] = await db.query<{ entries: unknown; duplicates: unknown }>(
        `SELECT (SELECT COUNT(*) FROM queued_messages) AS entries,
        COUNT(*) AS duplicates FROM (
            SELECT 1 FROM queued_messages GROUP BY direction, "sourceMessageId" HAVING COUNT(*)>1
        ) AS conflicts`,
        { type: QueryTypes.SELECT }
    );
    const entries = Number(counts.entries);
    const duplicates = Number(counts.duplicates);
    if (
        !Number.isSafeInteger(entries) ||
        !Number.isSafeInteger(duplicates) ||
        duplicates < 0 ||
        duplicates > entries
    )
        throw new Error('Invalid queue counts');
    return { entries, duplicates };
}

async function ledgerPosition(
    db: Sequelize,
    table: 'SequelizeMeta' | typeof MIGRATIONS_TABLE
) {
    if (!(await db.getQueryInterface().tableExists(table))) return 'missing';
    const [row] = await db.query<{ name: unknown }>(
        `SELECT MAX(name) AS name FROM "${table}"`,
        { type: QueryTypes.SELECT }
    );
    if (row.name === null) return 'empty';
    if (
        typeof row.name !== 'string' ||
        !/^\d{5}-[a-z0-9-]+(?:\.js)?$/.test(row.name)
    )
        throw new Error('Invalid migration name');
    return row.name;
}

export async function migrationPreflight(db: Sequelize) {
    const relay = await ledgerPosition(db, 'SequelizeMeta');
    const addons = await ledgerPosition(db, MIGRATIONS_TABLE);
    const { entries, duplicates } = await queuePreflight(db);
    const lines = [
        `Relay (SequelizeMeta): ${relay}`,
        `Add-ons (addon_migrations): ${addons}`,
        `Queued messages: ${entries}. Duplicate direction/sourceMessageId groups: ${duplicates}.`,
    ];
    if (duplicates)
        lines.push(
            'Blocked: duplicate groups prevent the relay 00003 unique index.'
        );
    else lines.push('No conflicts with the relay 00003 unique index.');
    return { report: lines.join('\n'), blocked: duplicates > 0 };
}

function messageId(value: unknown) {
    return validMessageId(value) ? value : null;
}

function reviewRow(row: Record<string, unknown>) {
    const { id, channelLinkId, direction, retryCount, state } = row;
    if (
        typeof id !== 'string' ||
        !UUID.test(id) ||
        typeof channelLinkId !== 'string' ||
        !UUID.test(channelLinkId) ||
        (direction !== 'discord_to_fluxer' &&
            direction !== 'fluxer_to_discord') ||
        typeof retryCount !== 'number' ||
        !Number.isSafeInteger(retryCount) ||
        retryCount < 0 ||
        (state !== 'in_flight' &&
            state !== 'receipt' &&
            state !== 'terminal' &&
            state !== 'pending')
    )
        throw new Error('Invalid queue metadata');
    return {
        id,
        channelLinkId,
        direction,
        state,
        retryCount,
        sourceMessageId: messageId(row.sourceMessageId),
        deliveredMessageId: messageId(row.deliveredMessageId),
    };
}

// Never fetch payloads, arbitrary error strings or webhook credentials.
export async function reviewPage(db: Sequelize, after: string | null) {
    if (after !== null && !UUID.test(after)) throw new Error('Invalid cursor');
    const rows = await db.query<Record<string, unknown>>(
        `SELECT id, direction, "channelLinkId", "sourceMessageId", "deliveredMessageId", "retryCount",
         CASE WHEN uncertain THEN 'in_flight'
              WHEN "deliveredMessageId" IS NOT NULL THEN 'receipt'
              WHEN "retryCount" >= :attempts THEN 'terminal'
              ELSE 'pending' END AS state
         FROM queued_messages ${after === null ? '' : 'WHERE id > :after'}
         ORDER BY id LIMIT ${PAGE + 1}`,
        {
            type: QueryTypes.SELECT,
            replacements: { after, attempts: MAX_ATTEMPTS },
        }
    );
    const entries = rows.slice(0, PAGE).map(reviewRow);
    return { entries, next: rows.length > PAGE ? entries[PAGE - 1].id : null };
}

function threadRow(row: Record<string, unknown>) {
    const { id, side, receiptId } = row;
    if (
        typeof id !== 'string' ||
        !UUID.test(id) ||
        (side !== 'discord' && side !== 'fluxer')
    )
        throw new Error('Invalid thread delivery');
    return {
        id,
        side,
        state: receiptId === null ? 'unknown' : 'receipt',
        discordThreadId: messageId(row.discordId),
        fluxerThreadId: messageId(row.fluxerId),
        sourceMessageId: messageId(row.messageId),
        deliveredMessageId: messageId(receiptId),
    };
}

export async function reviewThreads(db: Sequelize, after: string | null) {
    if (db.getDialect() !== 'postgres' || (after !== null && !UUID.test(after)))
        throw new Error('Invalid thread inspection');
    const rows = await db.query<Record<string, unknown>>(
        `SELECT id,side,"discordId","fluxerId","messageId","receiptId"
         FROM ${TABLES.threadDeliveries} ${after === null ? '' : 'WHERE id > :after'}
         ORDER BY id LIMIT ${PAGE + 1}`,
        { type: QueryTypes.SELECT, replacements: { after } }
    );
    const entries = rows.slice(0, PAGE).map(threadRow);
    return { entries, next: rows.length > PAGE ? entries[PAGE - 1].id : null };
}
