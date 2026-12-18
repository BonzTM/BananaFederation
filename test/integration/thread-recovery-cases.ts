import { TABLES } from '../../src/core/db/schema';
import { ThreadRelay } from '../../src/modules/threads/threadRelay';
import { FakeLinker } from '../modules/guild-sync/fake-store';
import { createRecordingLogger } from '../support/fakes';
import { reviewThreads } from '../../src/modules/relay/queueReview';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { Sequelize } from 'sequelize';
import { down } from '../../src/core/db/moduleMigrations/00018-thread-recovery';
import type { PostgresGuildSyncStore } from '../../src/modules/guild-sync/store';
import { PostgresThreadRecovery } from '../../src/modules/threads/threadRecovery';

interface Fixture {
    db: Sequelize;
    store: PostgresGuildSyncStore;
    linkId: string;
}

async function mapping(
    { db, store, linkId }: Fixture,
    discordId: string,
    fluxerId: string
) {
    const pair = { guildLinkId: linkId, discordId, fluxerId };
    await store.insertMapping(
        { ...pair, kind: 'thread', createdBySync: true, appliedFields: {} },
        new Date()
    );
    return { pair, recovery: new PostgresThreadRecovery(db) };
}

export function threadRecoveryCases(get: () => Fixture) {
    it('persists independent thread cursors and rejects regressions and stale mappings', async () => {
        const { db } = get();
        const { recovery } = await mapping(get(), '7301', '8301');
        const scan = await recovery.cursor('discord', '7301');
        assert.ok(scan);
        assert.equal(scan.afterId, null);
        await recovery.advance(scan, '99');
        await recovery.advance(scan, '100');
        const restart = new PostgresThreadRecovery(db);
        assert.equal((await restart.cursor('discord', '7301'))?.afterId, '100');
        assert.equal((await restart.cursor('fluxer', '8301'))?.afterId, null);
        await assert.rejects(restart.advance(scan, '9'), /Stale/);
        await assert.rejects(
            restart.advance({ ...scan, fluxerId: '8302' }, '101'),
            /Stale/
        );
        await assert.rejects(restart.advance(scan, 'bogus'));
    });

    activeUpload(get);
    crashRecovery(get);
    cleanupFailure(get);
    receiptRecovery(get);
    invalidReceipt(get);
    liveRetry(get);
    concurrentSubmissions(get);
}

function activeUpload(get: () => Fixture) {
    it('protects an active upload past the crash cutoff across relay instances', async () => {
        const { db, store } = get();
        const { pair, recovery } = await mapping(get(), '7302', '8302');
        const reply = {
            from: 'fluxer' as const,
            pair,
            sourceId: '8102',
            now: new Date(0),
        };
        let calls = 0;
        await recovery.deliver({
            ...reply,
            send: async () => {
                calls++;
                await assert.rejects(
                    new PostgresThreadRecovery(db).deliver({
                        ...reply,
                        now: new Date(600_000),
                        send: async () => {
                            calls++;
                            return '7103';
                        },
                    }),
                    /in progress/
                );
                return '7102';
            },
        });
        assert.equal(calls, 1);
        assert.equal(
            (await store.findThreadMessage('discord', '7102'))?.fluxerMessageId,
            '8102'
        );
    });
}

function crashRecovery(get: () => Fixture) {
    it('immediately reclaims a reservation from the prior writer and blocks rollback while reserved', async () => {
        const { db, store } = get();
        const { pair, recovery } = await mapping(get(), '7303', '8303');
        const scan = await recovery.cursor('discord', pair.discordId);
        assert.ok(scan);
        await db.query(
            `INSERT INTO ${TABLES.threadDeliveries}
             (id,"mapId","guildLinkId","discordId","fluxerId",side,"messageId","createdAt")
             VALUES (gen_random_uuid(),$1,$2,'7303','8303','discord','7103',$3)`,
            { bind: [scan.mapId, pair.guildLinkId, new Date(0)] }
        );
        let calls = 0;
        const request = {
            from: 'discord' as const,
            pair,
            sourceId: '7103',
            now: new Date(2_000),
            send: async () => {
                calls++;
                return '8103';
            },
        };
        const restart = new PostgresThreadRecovery(db, 1_000);
        await assert.rejects(
            down({ context: db.getQueryInterface() }),
            /Unresolved/
        );
        await restart.deliver(request);
        assert.equal(calls, 1);
        assert.equal(
            (await store.findThreadMessage('discord', '7103'))?.fluxerMessageId,
            '8103'
        );
    });
}

function receiptRecovery(get: () => Fixture) {
    it('repairs a saved receipt without sending after the mapping insert failed', async () => {
        const { db, store } = get();
        const { pair, recovery } = await mapping(get(), '7304', '8304');
        await store.saveThreadMessage(
            {
                guildLinkId: pair.guildLinkId,
                discordThreadId: '7304',
                fluxerThreadId: '8304',
                discordMessageId: '7199',
                fluxerMessageId: '8104',
            },
            new Date()
        );
        let calls = 0;
        const reply = {
            from: 'discord' as const,
            pair,
            sourceId: '7104',
            now: new Date(),
            send: async () => {
                calls++;
                return '8104';
            },
        };
        await assert.rejects(recovery.deliver(reply), {
            name: 'SequelizeUniqueConstraintError',
        });
        const receipt = (await reviewThreads(db, null)).entries.find(
            (entry) => entry.sourceMessageId === '7104'
        );
        assert.equal(receipt?.state, 'receipt');
        assert.equal(receipt?.deliveredMessageId, '8104');
        await store.deleteThreadMessage('discord', '7199');
        await new PostgresThreadRecovery(db).deliver({
            ...reply,
            now: new Date(reply.now.getTime() + 600_000),
        });
        assert.equal(calls, 1);
        assert.equal(
            (await store.findThreadMessage('discord', '7104'))?.fluxerMessageId,
            '8104'
        );
    });
}

function invalidReceipt(get: () => Fixture) {
    it('refuses an inactive pair and retries an invalid receipt', async () => {
        const { db } = get();
        const { pair, recovery } = await mapping(get(), '7305', '8305');
        let calls = 0;
        const reply = {
            from: 'discord' as const,
            pair,
            sourceId: '7105',
            now: new Date(),
            send: async () => {
                calls++;
                return calls === 1 ? 'unexpected' : '8105';
            },
        };
        await assert.rejects(
            recovery.deliver({ ...reply, pair: { ...pair, fluxerId: '8306' } })
        );
        assert.equal(calls, 0);
        await assert.rejects(recovery.deliver(reply), /receipt/);
        await new PostgresThreadRecovery(db).deliver(reply);
        assert.equal(calls, 2);
    });
}

async function liveFixture(
    fixture: Fixture,
    id: string,
    send: () => Promise<string>
) {
    const { db, store, linkId } = fixture;
    const { pair } = await mapping(fixture, '730' + id, '830' + id);
    const links = new FakeLinker();
    await links.link(linkId, '71', '81');
    const logger = createRecordingLogger();
    const clock = { now: 1000 };
    const create = () =>
        new ThreadRelay({
            store,
            delivery: new PostgresThreadRecovery(db, 500),
            links,
            active: () => true,
            now: () => new Date(clock.now),
            logger,
            ports: {
                send,
                edit: async () => assert.fail(),
                remove: async () => assert.fail(),
                fetch: async () => 'body',
            },
        });
    const event = {
        id: '710' + id,
        channelId: pair.discordId,
        parentId: '71',
        webhookId: null,
    };
    return { event, create, clock, logger };
}

function liveRetry(get: () => Fixture) {
    it('retries a timed out live send at startup and skips the mapped reply', async () => {
        const { store } = get();
        let calls = 0;
        const { create, event } = await liveFixture(get(), '7', async () => {
            calls++;
            if (calls === 1) throw new Error('timeout');
            return '8107';
        });
        const original = create();
        await original.created('discord', event, 'body');
        assert.equal(calls, 1);
        assert.equal(await original.stop(1000), true);
        const restart = create();
        await restart.caughtUp('discord', event, 'body');
        await restart.caughtUp('discord', event, 'body');
        assert.equal(calls, 2);
        assert.equal(
            (await store.findThreadMessage('discord', event.id))
                ?.fluxerMessageId,
            '8107'
        );
    });
}

function cleanupFailure(get: () => Fixture) {
    it('keeps a failed cleanup parked until the reservation expires', async () => {
        const { db, store } = get();
        let calls = 0;
        const fixture = await liveFixture(get(), '8', async () => {
            calls++;
            if (calls > 1) return '8108';
            db.addHook('beforeQuery', 'failCleanup', () => {
                throw new Error('delete unavailable');
            });
            throw new Error('timeout');
        });
        const { event, clock, logger } = fixture;
        const relay = fixture.create();
        try {
            await relay.created('discord', event, 'body');
        } finally {
            db.removeHook('beforeQuery', 'failCleanup');
        }
        const row = (await reviewThreads(db, null)).entries.find(
            (entry) => entry.sourceMessageId === event.id
        );
        assert.equal(row?.state, 'unknown');
        clock.now += 300_000;
        for (let i = 0; i < 3; i++) await relay.flush();
        assert.match(
            logger.entries[logger.entries.length - 1]?.message ?? '',
            /still fresh/
        );
        assert.equal(calls, 1);
        clock.now++;
        await relay.flush();
        assert.equal(calls, 2);
        assert.equal(
            (await store.findThreadMessage('discord', event.id))
                ?.fluxerMessageId,
            '8108'
        );
    });
}

function concurrentSubmissions(get: () => Fixture) {
    it('keeps one mapping per reply under duplicate concurrent submissions', async () => {
        const { store } = get();
        const { pair, recovery } = await mapping(get(), '7306', '8306');
        const calls = new Set<string>();
        let sends = 0;
        const submit = async (i: number) => {
            const sourceId = String(100000 + i);
            return recovery.deliver({
                from: 'discord',
                pair,
                sourceId,
                now: new Date(),
                send: async () => {
                    sends++;
                    calls.add(sourceId);
                    return String(200000 + i);
                },
            });
        };
        for (let batch = 0; batch < 20; batch++) {
            const inputs = Array.from({ length: 10 }, (_, n) => batch * 10 + n);
            const results = await Promise.allSettled(
                inputs.flatMap((i) => [submit(i), submit(i)])
            );
            assert.equal(
                results.filter((r) => r.status === 'fulfilled').length,
                inputs.length
            );
            for (const result of results)
                if (result.status === 'rejected')
                    assert.match(
                        result.reason.message,
                        /Thread delivery in progress/
                    );
            for (const i of inputs) {
                const row = await store.findThreadMessage(
                    'discord',
                    String(100000 + i)
                );
                assert.equal(row?.fluxerMessageId, String(200000 + i));
            }
        }
        assert.equal(sends, 200);
        assert.equal(calls.size, 200);
    });
}
