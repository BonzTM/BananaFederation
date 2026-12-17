import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { it } from 'node:test';
import { Sequelize } from 'sequelize';
import { Events, type Client as Fluxer } from '@fluxerjs/core';
import type { Client as Discord } from 'discord.js';
import { createRecordingLogger } from '../../support/fakes';
import {
    RelayHealth,
    databaseAvailable,
} from '../../../src/core/health/RelayHealth';
import { responseJson } from '../../../src/core/health/responseJson';

const gateways = () => ({ discord: true, fluxer: true });
const database = async () => true;
const counts = {
    historyHolds: 1,
    historyFailed: 2,
    archiveBlocked: 4,
    archiveFileProblems: 5,
};
const addons = {
    migrated: true,
    stopping: () => false,
    degraded: () => false,
    read: async () => counts,
};

it('stays unready until sampled and rejects stale, failed and draining states', async () => {
    let now = 1,
        ok = true,
        stopping = false;
    const health = new RelayHealth(() => now);
    assert.equal(health.snapshot().ready, false);
    await health.start({
        gateways,
        database: async () => {
            if (!ok) throw new Error('down');
            return true;
        },
        addons: { ...addons, stopping: () => stopping },
    });
    assert.ok(health.snapshot().ready);
    assert.deepEqual(health.snapshot().counts, counts);
    now += 90000;
    assert.equal(health.snapshot().ready, false);
    assert.equal(health.snapshot().counts, undefined);
    await health.sample();
    assert.ok(health.snapshot().ready);
    ok = false;
    await health.sample();
    assert.equal(health.snapshot().ready, false);
    assert.equal(health.snapshot().dbAt, now);
    ok = true;
    await health.sample();
    stopping = true;
    assert.equal(health.snapshot().ready, false);
});

it('admits one database sample and discards a late success', async () => {
    let calls = 0,
        now = 1;
    const health = new RelayHealth(() => now);
    let resolve!: (value: boolean) => void;
    const pending = new Promise<boolean>((r) => {
        resolve = r;
    });
    const start = health.start({
        gateways,
        database: () => {
            calls++;
            return pending;
        },
    });
    await health.sample();
    assert.equal(calls, 1);
    now += 91000;
    resolve(true);
    await start;
    assert.equal(health.snapshot().ready, false);
    await health.sample();
    assert.ok(health.snapshot().ready);
    assert.equal(health.snapshot().degraded, false);
});

it('keeps optional failures distinct from a base relay outage', async () => {
    let reads = 0;
    const read = async () => {
        reads++;
        throw new Error('unavailable');
    };
    for (const migrated of [false, true]) {
        const health = new RelayHealth();
        await health.start({
            gateways,
            database,
            addons: { ...addons, migrated, read },
        });
        assert.ok(health.snapshot().ready);
        assert.ok(health.snapshot().degraded);
        assert.equal(health.snapshot().counts, undefined);
        assert.equal(reads, Number(migrated));
    }
});

it('detects unavailable tables and read-only SQLite connections without a probe write', async () => {
    const db = new Sequelize({
        dialect: 'sqlite',
        storage: ':memory:',
        logging: false,
    });
    try {
        await assert.rejects(databaseAvailable(db), /message_links/);
        await db.query('CREATE TABLE message_links (id text)');
        assert.equal(await databaseAvailable(db), true);
        await db.query('PRAGMA query_only=1');
        assert.equal(await databaseAvailable(db), false);
    } finally {
        await db.close();
    }
});

it('tracks all shard disconnects without a push URL and detaches old clients', async () => {
    const { default: Health } =
        await import('../../../src/core/health/HealthCheckService');
    const health = new Health(null, null, createRecordingLogger());
    const client = () =>
        Object.assign(new EventEmitter(), {
            isReady: () => true,
        }) as unknown as Fluxer;
    const first = client();
    const discord = { ws: { status: 0 }, isReady: () => true };
    health.setDiscordClient(discord as unknown as Discord);
    health.setFluxerClient(first);
    assert.deepEqual(health.gateways(1), gateways());
    first.emit(Events.ShardDisconnect, 0, 1001);
    first.emit(Events.ShardDisconnect, 1, 1001);
    first.emit(Events.ShardResumed, 0);
    assert.equal(health.gateways(1).fluxer, false);
    first.emit(Events.ShardReady, 1);
    assert.ok(health.gateways(1).fluxer);
    health.setFluxerClient(client());
    first.emit(Events.ShardDisconnect, 0, 1001);
    discord.ws.status = 1;
    assert.deepEqual(health.gateways(1), { discord: false, fluxer: true });
});

it('bounds health acknowledgements even without a length header', async () => {
    await assert.rejects(responseJson(new Response('12345'), 4), /too large/);
    await assert.rejects(responseJson(new Response('x'), 1), SyntaxError);
    assert.deepEqual(await responseJson(Response.json({ ok: true }), 64), {
        ok: true,
    });
});

it('serializes active probes, expires old observations and drains once after recovery', async () => {
    const { default: Health } =
        await import('../../../src/core/health/HealthCheckService');
    let up = false,
        requests = 0,
        drains = 0;
    const request: typeof fetch = async (url, init) => {
        assert.equal(new URL(String(url)).origin, 'https://fixture.invalid');
        assert.equal(init?.redirect, 'error');
        requests++;
        return Response.json({ ok: true });
    };
    const health = new Health(
        null,
        'https://fixture.invalid',
        createRecordingLogger(),
        request
    );
    const client = Object.assign(new EventEmitter(), {
        isReady: () => true,
        fetchApplication: async () => {
            if (!up) throw new Error('failed');
        },
    });
    health.setFluxerClient(client as unknown as Fluxer);
    health.setOnFluxerRecovered(() => drains++);
    assert.equal(health.gateways(Date.now()).fluxer, false);
    await Promise.all([
        health.pushFluxerHealthStatus(),
        health.pushFluxerHealthStatus(),
    ]);
    assert.equal(requests, 1);
    assert.equal(health.gateways(Date.now()).fluxer, false);
    up = true;
    await health.pushFluxerHealthStatus();
    await health.pushFluxerHealthStatus();
    assert.equal(requests, 3);
    assert.equal(drains, 1);
    assert.ok(health.gateways(Date.now()).fluxer);
    assert.equal(health.gateways(Date.now() + 90000).fluxer, false);
});
