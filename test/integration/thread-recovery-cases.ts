import { ThreadRelay } from '../../src/guild-sync/threadRelay';
import { FakeLinker } from '../guild-sync/fake-store';
import { createRecordingLogger } from '../addons/fakes';
import { reviewThreads } from '../../src/relay-extras/queueReview';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { Sequelize } from 'sequelize';
import { down } from '../../src/addons/db/migrations/00018-thread-recovery';
import type { PostgresGuildSyncStore } from '../../src/guild-sync/store';
import { PostgresThreadRecovery } from '../../src/guild-sync/threadRecovery';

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

    it('allows one concurrent thread send and stores the reverse mapping', async () => {
        const { store } = get();
        const { pair, recovery } = await mapping(get(), '7302', '8302');
        let calls = 0;
        const submit = () =>
            recovery.deliver({
                from: 'fluxer',
                pair,
                sourceId: '8102',
                now: new Date(),
                send: async () => {
                    calls++;
                    return '7102';
                },
            });
        const results = await Promise.allSettled([submit(), submit()]);
        assert.equal(calls, 1);
        assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
        assert.equal(
            (await store.findThreadMessage('discord', '7102'))?.fluxerMessageId,
            '8102'
        );
    });

    it('retains unknown outcomes across restarts and refuses a rollback', async () => {
        const { db } = get();
        const { pair, recovery } = await mapping(get(), '7303', '8303');
        let calls = 0;
        const request = {
            from: 'discord' as const,
            pair,
            sourceId: '7103',
            now: new Date(),
            send: async () => {
                calls++;
                throw new Error('lost response');
            },
        };
        await assert.rejects(recovery.deliver(request), /lost response/);
        await assert.rejects(
            new PostgresThreadRecovery(db).deliver(request),
            /review/
        );
        const held = (await reviewThreads(db, null)).entries.find(
            (entry) => entry.sourceMessageId === '7103'
        );
        assert.equal(held?.state, 'unknown');
        assert.equal(held?.deliveredMessageId, null);
        await assert.rejects(
            down({ context: db.getQueryInterface() }),
            /Unresolved/
        );
        assert.equal(calls, 1);
    });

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
        await new PostgresThreadRecovery(db).deliver(reply);
        assert.equal(calls, 1);
        assert.equal(
            (await store.findThreadMessage('discord', '7104'))?.fluxerMessageId,
            '8104'
        );
    });
    it('refuses to post outside the active pair and holds invalid responses', async () => {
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
                return 'unexpected';
            },
        };
        await assert.rejects(
            recovery.deliver({ ...reply, pair: { ...pair, fluxerId: '8306' } })
        );
        assert.equal(calls, 0);
        await assert.rejects(recovery.deliver(reply), /receipt/);
        await assert.rejects(
            new PostgresThreadRecovery(db).deliver(reply),
            /review/
        );
        assert.equal(calls, 1);
    });

    it('does not repost a lost live response when startup sees the same reply', async () => {
        const { db, store, linkId } = get();
        const { pair } = await mapping(get(), '7307', '8307');
        const links = new FakeLinker();
        await links.link(linkId, '71', '81');
        let calls = 0;
        const create = () =>
            new ThreadRelay({
                store,
                delivery: new PostgresThreadRecovery(db),
                links,
                active: () => true,
                now: () => new Date(),
                logger: createRecordingLogger(),
                ports: {
                    send: async () => {
                        calls++;
                        throw new Error('lost reply');
                    },
                    edit: async () => assert.fail(),
                    remove: async () => assert.fail(),
                    fetch: async () => null,
                },
            });
        const event = {
            id: '7107',
            channelId: pair.discordId,
            parentId: '71',
            webhookId: null,
        };
        const original = create();
        await original.created('discord', event, 'body');
        assert.equal(calls, 1);
        assert.equal(await original.stop(1000), true);
        await assert.rejects(
            create().caughtUp('discord', event, 'body'),
            /needs review/
        );
        assert.equal(calls, 1);
        assert.equal(await store.findThreadMessage('discord', event.id), null);
    });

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
                        /needs review|already mapped/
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
