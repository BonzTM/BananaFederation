import { up as pendingToken } from '../../../src/core/db/migrations/00005-webhook-token-pending';
import {
    migrationPreflight,
    queuePreflight,
    reviewPage,
} from '../../../src/modules/relay/queueReview';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import type { Sequelize } from 'sequelize';
import {
    up as recovery,
    down as rollback,
} from '../../../src/core/db/migrations/00003-relay-recovery';
import { up as baseline } from '../../../src/core/db/migrations/00001-baseline';
import { SqlCatchUpStore } from '../../../src/modules/relay/catchUp/store';
import { HOUR, idAt, NOW } from './catch-up-fakes';

export const GUILD_LINK = '00000000-0000-4000-8000-000000000001';
export const CHANNEL_LINK = '00000000-0000-4000-8000-000000000002';
const OTHER_LINK = '00000000-0000-4000-8000-000000000003';

/** The process start the cases split links at. */
export const BOOT = new Date(NOW - HOUR);

export const OLD_DISCORD = idAt(NOW - 5 * HOUR);
export const NEWEST_DISCORD = idAt(NOW - 2 * HOUR);
export const NEWEST_FLUXER = idAt(NOW - 2 * HOUR, 7);
/** Bridged after the process started: live work, not a gap bound. */
const LIVE_DISCORD = idAt(NOW - HOUR / 2);

async function insertChannelLink(db: Sequelize, id: string, n: number) {
    await db.query(
        `INSERT INTO channel_links (id, "guildLinkId", "discordChannelId", "fluxerChannelId", "discordWebhookId", "discordWebhookToken", "fluxerWebhookId", "fluxerWebhookToken", "linkId", "createdAt")
         VALUES (:id, :guild, :dc, :fc, 'dw', 'dt', 'fw', 'ft', :linkId, :at)`,
        {
            replacements: {
                id,
                guild: GUILD_LINK,
                dc: `dc-${n}`,
                fc: `fc-${n}`,
                linkId: `l${n}`,
                at: new Date(NOW - 100 * HOUR),
            },
        }
    );
}

async function insertMessageLink(
    db: Sequelize,
    channelLinkId: string,
    ids: { discord: string; fluxer: string },
    at: Date
) {
    await db.query(
        `INSERT INTO message_links (id, "guildLinkId", "channelLinkId", "discordMessageId", "fluxerMessageId", "createdAt")
         VALUES (:id, :guild, :channel, :discord, :fluxer, :at)`,
        {
            replacements: {
                id: randomUUID(),
                guild: GUILD_LINK,
                channel: channelLinkId,
                ...ids,
                at,
            },
        }
    );
}

/** The relay's tables (baseline migration) and a few links. */
export async function prepareRelay(db: Sequelize): Promise<void> {
    await baseline({
        name: '00001-baseline',
        context: db.getQueryInterface(),
    } as Parameters<typeof baseline>[0]);
    await db.query(
        `INSERT INTO guild_links (id, "discordGuildId", "fluxerGuildId", "createdAt")
         VALUES (:id, 'dg', 'fg', :at)`,
        { replacements: { id: GUILD_LINK, at: new Date(NOW - 100 * HOUR) } }
    );
    await insertChannelLink(db, CHANNEL_LINK, 1);
    await insertChannelLink(db, OTHER_LINK, 2);
    const before = new Date(BOOT.getTime() - 60_000);
    // A short ID sorts after a long one as text: '9' > '1...'.
    await insertMessageLink(
        db,
        CHANNEL_LINK,
        { discord: '9', fluxer: '8' },
        before
    );
    await insertMessageLink(
        db,
        CHANNEL_LINK,
        { discord: OLD_DISCORD, fluxer: idAt(NOW - 5 * HOUR, 1) },
        before
    );
    await insertMessageLink(
        db,
        CHANNEL_LINK,
        { discord: NEWEST_DISCORD, fluxer: NEWEST_FLUXER },
        before
    );
    await insertMessageLink(
        db,
        CHANNEL_LINK,
        { discord: LIVE_DISCORD, fluxer: idAt(NOW - HOUR / 2, 1) },
        new Date(BOOT.getTime() + 60_000)
    );
    await insertMessageLink(
        db,
        OTHER_LINK,
        { discord: idAt(NOW - 10_000), fluxer: idAt(NOW - 10_000, 1) },
        before
    );
    await rehearseUpgrade(db);
}

async function legacyEntry(db: Sequelize, id: string) {
    await db.query(
        `INSERT INTO queued_messages (id, direction, "channelLinkId", "sourceMessageId", payload, "retryCount", "createdAt")
         VALUES (:id, 'discord_to_fluxer', :channel, 'd-queued', 'private fixture', 0, :at)`,
        {
            replacements: {
                id,
                channel: CHANNEL_LINK,
                at: new Date(NOW),
            },
        }
    );
}

async function rehearseUpgrade(db: Sequelize) {
    await db.query(
        'CREATE TABLE "SequelizeMeta" (name varchar(255) PRIMARY KEY)'
    );
    await db.query(
        `INSERT INTO "SequelizeMeta" VALUES ('00002-add-channel-link-indexes.js')`
    );
    const clean = await migrationPreflight(db);
    assert.equal(clean.blocked, false);
    assert.match(clean.report, /00002-add-channel-link-indexes.js/);
    assert.match(clean.report, /Queued messages: 0/);
    const duplicate = randomUUID();
    await legacyEntry(db, randomUUID());
    await legacyEntry(db, duplicate);
    assert.deepEqual(await queuePreflight(db), { entries: 2, duplicates: 1 });
    const blocked = await migrationPreflight(db);
    assert.equal(blocked.blocked, true);
    assert.match(blocked.report, /Queued messages: 2.*groups: 1/);
    assert.match(blocked.report, /Blocked/);
    const upgrade = () =>
        recovery({
            name: '00003-relay-recovery',
            context: db.getQueryInterface(),
        } as Parameters<typeof recovery>[0]);
    await assert.rejects(
        Promise.resolve().then(upgrade),
        /unique|Validation error|constraint/i
    );
    assert.deepEqual(await queuePreflight(db), { entries: 2, duplicates: 1 });
    const columns = await db
        .getQueryInterface()
        .describeTable('queued_messages');
    assert.ok(!('uncertain' in columns));
    await db
        .getQueryInterface()
        .bulkDelete('queued_messages', { id: duplicate });
    await upgrade();
    await pendingToken({
        name: '00005-webhook-token-pending',
        context: db.getQueryInterface(),
    });
}

/** The cases that need only the relay's tables. */
export function relayCases(db: () => Sequelize): void {
    const store = () => new SqlCatchUpStore(db(), () => false);

    it('preserves a pre-upgrade queue row and prevents duplicate reservations', async () => {
        const [rows] = await db().query(
            `SELECT payload, uncertain, "retryAfter", "deliveredMessageId" FROM queued_messages WHERE "sourceMessageId"='d-queued'`
        );
        const row = rows[0] as Record<string, unknown>;
        assert.equal(row.payload, 'private fixture');
        assert.equal(Boolean(row.uncertain), false);
        assert.equal(row.retryAfter, null);
        assert.equal(row.deliveredMessageId, null);
        await assert.rejects(
            db().query(
                `INSERT INTO queued_messages (id, direction, "channelLinkId", "sourceMessageId", payload, "retryCount", "createdAt")
            VALUES (:id, 'discord_to_fluxer', :channel, 'd-queued', '{}', 0, :at)`,
                {
                    replacements: {
                        id: randomUUID(),
                        channel: CHANNEL_LINK,
                        at: new Date(NOW),
                    },
                }
            ),
            { name: 'SequelizeUniqueConstraintError' }
        );
    });
    it('lists safe metadata after the upgrade without leaking legacy content', async () => {
        const page = await reviewPage(db(), null);
        assert.equal(page.next, null);
        assert.equal(page.entries.length, 1);
        assert.equal(page.entries[0].state, 'pending');
        assert.equal(page.entries[0].sourceMessageId, null);
        assert.doesNotMatch(JSON.stringify(page), /private fixture|d-queued/);
    });
    it('persists independent cursors across restarts and refuses regression', async () => {
        await store().advance(CHANNEL_LINK, 'discord', NEWEST_DISCORD);
        await store().advance(CHANNEL_LINK, 'discord', OLD_DISCORD);
        assert.equal(
            await store().cursor(CHANNEL_LINK, 'discord'),
            NEWEST_DISCORD
        );
        assert.equal(await store().cursor(CHANNEL_LINK, 'fluxer'), null);
        assert.equal(await store().cursor(OTHER_LINK, 'discord'), null);
        await assert.rejects(store().advance(CHANNEL_LINK, 'fluxer', 'broken'));
    });
    it('finds the newest message bridged before the process started', async () => {
        assert.equal(
            await store().newestBridged(CHANNEL_LINK, 'discord', BOOT),
            NEWEST_DISCORD
        );
        assert.equal(
            await store().newestBridged(CHANNEL_LINK, 'fluxer', BOOT),
            NEWEST_FLUXER
        );
    });

    it('returns null for a link with nothing bridged before', async () => {
        const early = new Date(NOW - 50 * HOUR);
        assert.equal(
            await store().newestBridged(CHANNEL_LINK, 'discord', early),
            null
        );
    });

    it('blocks rollback with unresolved queue work before touching checkpoints', async () => {
        await assert.rejects(
            rollback({
                name: '00003-relay-recovery',
                context: db().getQueryInterface(),
            } as Parameters<typeof rollback>[0]),
            /Drain the queue/
        );
        assert.equal(await store().isQueued('discord', 'd-queued'), true);
        assert.equal(await store().cursor(OTHER_LINK, 'fluxer'), null);
    });
    it('finds queued copies by direction', async () => {
        assert.equal(await store().isQueued('discord', 'd-queued'), true);
        assert.equal(await store().isQueued('fluxer', 'd-queued'), false);
        assert.equal(await store().isQueued('discord', 'other'), false);
    });

    it('reads no history table before the add-on migrations ran', async () => {
        const link = {
            id: CHANNEL_LINK,
            discordChannelId: 'dc-1',
            fluxerChannelId: 'fc-1',
        };
        assert.equal(await store().newestHistoryCopy(link, 'discord'), null);
        assert.equal(await store().isHistoryCopy('discord', 'x'), false);
    });
}
