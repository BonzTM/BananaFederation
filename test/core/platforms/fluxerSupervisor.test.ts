import type { FidelityRef } from '../../../src/modules/relay';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { it, type TestContext } from 'node:test';
import { Events, type Client } from '@fluxerjs/core';
import type HealthCheckService from '../../../src/core/health/HealthCheckService';
import { registerModuleShutdown } from '../../../src/core/modules/shutdown';
import { modules, recorder } from '../../support/platformFakes';

import {
    infrastructure,
    loadMain,
    root,
    settle,
} from '../../support/mainFakes';
const backoff = 20 * 60000;
type Replace = ReturnType<typeof modules>['replace'];

class Connection extends EventEmitter {
    destroy = recorder(undefined);
    fetchApplication = recorder(undefined);
    isReady() {
        return true;
    }
    disconnect() {
        this.emit(Events.ShardDisconnect, 0);
    }
}

type StarterArgs = {
    healthCheckService: HealthCheckService;
    fidelityRef: FidelityRef;
};

function connections(replace: Replace, failInitial: boolean) {
    let discordRef: FidelityRef | undefined;
    const fluxerRefs: FidelityRef[] = [];
    const discord = {
        ws: { status: 1 },
        isReady: () => true,
        application: { fetch: recorder(undefined) },
    };
    replace(
        root + 'wiring/discordEvents',
        async ({ healthCheckService, fidelityRef }: StarterArgs) => {
            discordRef = fidelityRef;
            healthCheckService.setDiscordClient(
                discord as unknown as import('discord.js').Client
            );
            return discord;
        }
    );
    let loginWait: Promise<void> | undefined;
    function pauseLogin() {
        let release!: () => void;
        loginWait = new Promise<void>((resolve) => {
            release = resolve;
        });
        return release;
    }
    const login = recorder(undefined);
    if (failInitial) login.fail();
    const drain = recorder(undefined);
    replace(
        root + 'modules/relay/MessageQueueService',
        class {
            drain = drain;
        }
    );
    replace(root + 'wiring/fluxerEvents', async (args: StarterArgs) => {
        fluxerRefs.push(args.fidelityRef);
        const client = new Connection();
        args.healthCheckService.setFluxerClient(client as unknown as Client);
        await login(args);
        if (loginWait) await loginWait;
        return client;
    });
    return {
        pauseLogin,
        login,
        drain,
        discord,
        discordRef: () => discordRef,
        fluxerRefs,
    };
}

function bootstrap({ replace, logger }: ReturnType<typeof modules>) {
    const signals = Object.assign(new EventEmitter(), {
        pid: 1,
        kill: recorder(undefined),
        exit: recorder(undefined),
    });
    let finish!: () => void;
    const stopping = new Promise<void>((resolve) => {
        finish = resolve;
    });
    let closing = false;
    const stop = () => {
        closing = true;
        return stopping;
    };
    let moduleRef: FidelityRef | undefined;
    const bootstrap = {
        config: { enabled: true },
        initDatabase: async () => {},
        discordExtension: () => ({}),
        start: async ({ fidelityRef }: { fidelityRef: FidelityRef }) => {
            moduleRef = fidelityRef;
            registerModuleShutdown({ stop }, logger, signals);
            return { stop, stopping: () => closing };
        },
    };
    let health!: HealthCheckService;
    replace(root + 'wiring/moduleRuntime', {
        configureModules: () => bootstrap,
        monitorRelay: (_: unknown, checks: HealthCheckService) => {
            health = checks;
        },
    });
    let ref!: { current: Connection | null };
    replace(root + 'modules/relay/catchUp/runtime', {
        configureCatchUp: () => ({
            start: (args: { fluxerClientRef: typeof ref }) => {
                ref = args.fluxerClientRef;
            },
        }),
    });
    return {
        moduleRef: () => moduleRef,
        signals,
        finish,
        checkDiscord: () => health.pushDiscordHealthStatus(),
        check: () => health.pushFluxerHealthStatus(),
        current: () => ref.current,
    };
}

async function boot(
    t: TestContext,
    failInitial = false,
    url = 'https://health.invalid'
) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
    t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal);
    const push = t.mock.method(globalThis, 'fetch', async () =>
        Response.json({ ok: true })
    );
    const mocks = modules(t);
    infrastructure(mocks.replace, url);
    const clients = connections(mocks.replace, failInitial);
    const runtime = bootstrap(mocks);
    loadMain(t, mocks);
    await settle();
    const advance = async (ms: number) => {
        t.mock.timers.tick(ms);
        await settle();
    };
    const down = async () => {
        runtime.current()?.disconnect();
        for (let i = 0; i < 5; i++) await runtime.check();
    };
    const logs = () =>
        mocks.logger.entries
            .map((e) => e.message)
            .filter((m) => m.startsWith('[Fluxer]'));
    return {
        logger: mocks.logger,
        push,
        ...clients,
        ...runtime,
        advance,
        down,
        logs,
    };
}

it('waits for five failed checks, destroys once and leaves a three-second gap before login', async (t) => {
    const f = await boot(t);
    const client = f.current();
    assert.ok(client);
    client.disconnect();
    for (let i = 0; i < 4; i++) await f.check();
    assert.equal(client.destroy.calls.length, 0);
    await f.check();
    assert.deepEqual(client.destroy.calls, [[]]);
    assert.equal(f.current(), null);
    await f.down();
    await f.advance(2999);
    assert.equal(f.login.calls.length, 1);
    await f.advance(1);
    assert.equal(f.login.calls.length, 2);
    assert.ok(f.current());
    assert.notEqual(f.current(), client);
    assert.deepEqual(f.logs(), [
        '[Fluxer] Restarting client (attempt #1)...',
        '[Fluxer] Client restarted successfully (attempt #1)',
    ]);
});

it('restarts after five failed checks without a health push URL', async (t) => {
    const f = await boot(t, false, '');
    const old = f.current();
    assert.ok(old);
    old.disconnect();
    for (let i = 0; i < 4; i++) await f.check();
    assert.equal(old.destroy.calls.length, 0);
    await f.check();
    assert.equal(old.destroy.calls.length, 1);
    await f.advance(3000);
    assert.equal(f.login.calls.length, 2);
    await f.check();
    assert.equal(f.drain.calls.length, 1);
    assert.equal(f.push.mock.callCount(), 0);
});

it('counts successful restarts until health recovers, then resets attempts and drains toward Fluxer', async (t) => {
    const f = await boot(t);
    for (let i = 0; i < 3; i++) {
        await f.down();
        await f.advance(3000);
    }
    assert.equal(f.login.calls.length, 4);
    await f.check();
    const [args] = f.login.calls[0] as [
        { webhookService: unknown; linkService: unknown },
    ];
    assert.deepEqual(f.drain.calls, [
        [args.webhookService, args.linkService, 'discord_to_fluxer'],
    ]);
    await f.down();
    assert.equal(
        f.logs().slice(-1)[0],
        '[Fluxer] Restarting client (attempt #1)...'
    );
    assert.equal(f.current(), null);
});

it('backs off after three restarts and cancels the retry on recovery', async (t) => {
    const f = await boot(t);
    for (let i = 0; i < 3; i++) {
        await f.down();
        await f.advance(3000);
    }
    const client = f.current();
    assert.ok(client);
    const [args] = f.login.calls[0] as [
        { healthCheckService: HealthCheckService },
    ];
    const reset = t.mock.method(
        args.healthCheckService,
        'resetFluxerDownCount'
    );
    await f.down();
    assert.equal(reset.mock.callCount(), 1);
    assert.equal(
        f.logs().slice(-1)[0],
        '[Fluxer] Entering 20-minute backoff before next restart'
    );
    await f.down();
    client.emit(Events.ShardResumed, 0);
    await f.check();
    assert.equal(f.drain.calls.length, 1);
    await f.advance(backoff - 1);
    assert.equal(client.destroy.calls.length, 0);
    await f.advance(1);
    assert.equal(client.destroy.calls.length, 0);
    await f.advance(3000);
    assert.equal(f.login.calls.length, 4);
    await f.down();
    assert.equal(f.current(), null);
});

it('rechecks health at retry time before destroying a resumed client', async (t) => {
    const f = await boot(t);
    const client = f.current();
    assert.ok(client);
    client.destroy.fail();
    await f.down();
    client.emit(Events.ShardResumed, 0);
    await f.advance(backoff);
    assert.equal(client.destroy.calls.length, 1);
    assert.equal(f.current(), client);
});

it('skips login when shutdown starts during the restart gap', async (t) => {
    const f = await boot(t);
    await f.down();
    assert.ok(f.signals.emit('SIGINT'));
    await f.advance(3000);
    assert.equal(f.login.calls.length, 1);
    f.finish();
    await settle();
});

it('continues startup after failed login and repeats fixed backoff on every failed retry', async (t) => {
    const f = await boot(t, true);
    assert.equal(f.current(), null);
    assert.equal(f.logs()[0], '[Fluxer] Initial connection failed:');
    for (let i = 1; i <= 4; i++) {
        f.login.fail();
        await f.advance(backoff - 1);
        assert.equal(f.login.calls.length, i);
        await f.advance(1);
        assert.equal(
            f.logs().slice(-1)[0],
            '[Fluxer] Restarting client (attempt #' + i + ')...'
        );
        await f.advance(2999);
        assert.equal(f.login.calls.length, i);
        await f.advance(1);
        assert.equal(
            f.logs().slice(-2)[0],
            '[Fluxer] Restart #' + i + ' failed:'
        );
        assert.equal(f.current(), null);
    }
    await f.advance(backoff);
    await f.advance(3000);
    assert.ok(f.current());
    assert.equal(f.login.calls.length, 6);
});

it('keeps the old reference after destroy fails and retries shutdown before reconnecting', async (t) => {
    const f = await boot(t);
    const old = f.current();
    assert.ok(old);
    old.destroy.fail();
    await f.down();
    assert.equal(f.current(), old);
    assert.equal(
        f.logs().slice(-2)[0],
        '[Fluxer] Cannot confirm shutdown. Deferring restart.'
    );
    await f.advance(backoff - 1);
    assert.equal(old.destroy.calls.length, 1);
    assert.equal(f.login.calls.length, 1);
    await f.advance(1);
    assert.equal(old.destroy.calls.length, 2);
    assert.equal(f.current(), null);
    await f.advance(3000);
    assert.ok(f.current());
    assert.notEqual(f.current(), old);
});

it('blocks a pending retry while add-ons are stopping', async (t) => {
    const f = await boot(t, true);
    await f.advance(backoff - 1);
    assert.ok(f.signals.emit('SIGTERM'));
    await f.advance(1);
    await f.advance(3000);
    assert.equal(f.current(), null);
    assert.equal(f.login.calls.length, 1);
    f.finish();
    await settle();
    assert.deepEqual(f.signals.kill.calls, [[1, 'SIGTERM']]);
});

it('drains toward Discord only when Discord recovers', async (t) => {
    const f = await boot(t);
    await f.checkDiscord();
    assert.equal(f.drain.calls.length, 0);
    f.discord.ws.status = 0;
    await f.checkDiscord();
    await f.checkDiscord();
    const [args] = f.login.calls[0] as [
        { webhookService: unknown; linkService: unknown },
    ];
    assert.deepEqual(f.drain.calls, [
        [args.webhookService, args.linkService, 'fluxer_to_discord'],
    ]);
});

it('requires five new down checks after a successful restart without an intervening recovery', async (t) => {
    const f = await boot(t);
    await f.down();
    await f.advance(3000);
    const replacement = f.current();
    assert.ok(replacement);
    assert.equal(f.login.calls.length, 2);
    replacement.disconnect();
    for (let i = 0; i < 4; i++) await f.check();
    assert.equal(replacement.destroy.calls.length, 0);
    assert.equal(f.current(), replacement);
    await f.check();
    assert.deepEqual(replacement.destroy.calls, [[]]);
    assert.equal(f.current(), null);
});

it('shares the rendering reference across both starters, bootstrap and a Fluxer restart', async (t) => {
    const f = await boot(t);
    const ref = f.discordRef();
    assert.ok(ref);
    assert.equal(ref.current, null);
    assert.strictEqual(f.fluxerRefs[0], ref);
    assert.strictEqual(f.moduleRef(), ref);
    const initial = f.current();
    assert.ok(initial);
    await f.down();
    await f.advance(3000);
    assert.ok(f.current());
    assert.notEqual(f.current(), initial);
    assert.strictEqual(f.fluxerRefs[1], ref);
});

it('keeps the login retry when a failed starter reports recovery without a live client', async (t) => {
    const f = await boot(t, true);
    const [args] = f.login.calls[0] as [StarterArgs];
    const client = new Connection();
    args.healthCheckService.setFluxerClient(client as unknown as Client);
    client.disconnect();
    await f.check();
    client.emit(Events.ShardResumed, 0);
    await f.check();
    await f.advance(backoff);
    await f.advance(3000);
    assert.equal(f.login.calls.length, 2);
    assert.ok(f.current());
});

async function restFailures(
    f: Awaited<ReturnType<typeof boot>>,
    count: number
) {
    for (let i = 0; i < 10 && i < count; i++) {
        f.current()?.fetchApplication.fail();
        await f.check();
    }
}

it('keeps an online gateway through ten REST failures and limits warnings to ten minutes', async (t) => {
    const f = await boot(t, false, '');
    const client = f.current();
    assert.ok(client);
    await restFailures(f, 10);
    assert.equal(client.destroy.calls.length, 0);
    assert.equal(client.fetchApplication.calls.length, 10);
    assert.equal(f.login.calls.length, 1);
    const warnings = () => f.logger.entries.filter((e) => e.level === 'warn');
    assert.equal(warnings().length, 1);
    await f.advance(599999);
    await restFailures(f, 1);
    assert.equal(warnings().length, 1);
    await f.advance(1);
    await restFailures(f, 1);
    assert.equal(warnings().length, 2);
});

it('counts only gateway failures after REST errors without a push URL', async (t) => {
    const f = await boot(t, false, '');
    const client = f.current();
    assert.ok(client);
    await restFailures(f, 4);
    t.mock.method(client, 'isReady', () => false);
    await restFailures(f, 4);
    assert.equal(client.destroy.calls.length, 0);
    await restFailures(f, 1);
    assert.equal(client.destroy.calls.length, 1);
    await f.advance(3000);
    assert.equal(f.login.calls.length, 2);
});

it('pushes REST failures as down and restarts after five with a URL', async (t) => {
    const f = await boot(t);
    const client = f.current();
    assert.ok(client);
    await restFailures(f, 5);
    assert.equal(client.destroy.calls.length, 1);
    assert.equal(f.push.mock.callCount(), 5);
    for (const call of f.push.mock.calls) {
        const url = new URL(String(call.arguments[0]));
        assert.equal(url.searchParams.get('status'), 'down');
        assert.equal(url.searchParams.get('msg'), 'Fluxer health check failed');
    }
});

it('restarts on the next five failures before the cancelled backoff expires', async (t) => {
    const f = await boot(t, false, '');
    for (let i = 0; i < 3; i++) {
        await f.down();
        await f.advance(3000);
    }
    const client = f.current();
    assert.ok(client);
    await f.down();
    assert.match(f.logs().slice(-1)[0] ?? '', /backoff/);
    const clear = t.mock.method(globalThis, 'clearTimeout');
    client.emit(Events.ShardResumed, 0);
    await restFailures(f, 1);
    assert.equal(clear.mock.callCount(), 1);
    await f.down();
    assert.equal(client.destroy.calls.length, 1);
    assert.match(f.logs().slice(-1)[0] ?? '', /attempt #1/);
    await f.advance(3000);
    assert.equal(f.login.calls.length, 5);
});

it('ignores five gateway failures after shutdown begins', async (t) => {
    const f = await boot(t, false, '');
    const client = f.current();
    assert.ok(client);
    assert.ok(f.signals.emit('SIGTERM'));
    await f.down();
    await f.advance(3000);
    assert.equal(client.destroy.calls.length, 0);
    assert.equal(f.login.calls.length, 1);
    f.finish();
    await settle();
});

it('detaches failed login clients and probes the replacement after backoff', async (t) => {
    const f = await boot(t, true, '');
    const [args] = f.login.calls[0] as [StarterArgs];
    const ready = t.mock.method(Connection.prototype, 'isReady');
    await f.check();
    assert.equal(ready.mock.callCount(), 0);
    assert.equal(args.healthCheckService.gateways(Date.now()).fluxer, false);
    await f.advance(backoff);
    await f.advance(3000);
    await f.check();
    assert.equal(f.current()?.fetchApplication.calls.length, 1);
    assert.equal(args.healthCheckService.gateways(Date.now()).fluxer, true);
});

for (const connected of [true, false]) {
    it(`samples the ${connected ? 'online' : 'disconnected'} gateway every 30 seconds during a stalled REST call`, async (t) => {
        const f = await boot(t, false, '');
        const client = f.current();
        assert.ok(client);
        const probe = t.mock.method(
            client,
            'fetchApplication',
            () => new Promise<never>(() => {})
        );
        if (!connected) client.disconnect();
        let completed = 0;
        for (let i = 1; i <= 5; i++) {
            await f.advance(30000);
            void f.check().then(() => {
                completed++;
            });
            await settle();
            assert.equal(
                client.destroy.calls.length,
                !connected && i === 5 ? 1 : 0
            );
        }
        assert.equal(completed, 5);
        assert.equal(probe.mock.callCount(), 1);
        await f.advance(3000);
        assert.equal(f.login.calls.length, connected ? 1 : 2);
    });
}

it('requires five fresh failures after a slow replacement login before READY', async (t) => {
    const f = await boot(t, false, '');
    const release = f.pauseLogin();
    await f.down();
    await f.advance(3000);
    assert.equal(f.current(), null);
    t.mock.method(Connection.prototype, 'isReady', () => false);
    for (let i = 0; i < 5; i++) {
        await f.advance(30000);
        await f.check();
    }
    release();
    await settle();
    const replacement = f.current();
    assert.ok(replacement);
    for (let i = 0; i < 4; i++) await f.check();
    assert.equal(replacement.destroy.calls.length, 0);
    await f.check();
    assert.equal(replacement.destroy.calls.length, 1);
});

it('keeps a connected gateway healthy during an API block and counts suppressed disconnects', async (t) => {
    const f = await boot(t, false, '');
    const client = f.current();
    assert.ok(client);
    const [args] = f.login.calls[0] as [StarterArgs];
    const probe = t.mock.method(client, 'fetchApplication', async () => {
        throw { code: 'IP_BANNED' };
    });
    await f.check();
    await settle();
    for (let i = 0; i < 5; i++) await f.check();
    assert.equal(await args.healthCheckService.fluxerHealthyNow(), true);
    const transitions = () =>
        f.logger.entries.filter(
            (e) => e.message === 'Fluxer health status: DOWN'
        );
    assert.equal(transitions().length, 0);
    assert.equal(client.destroy.calls.length, 0);
    await f.down();
    assert.equal(await args.healthCheckService.fluxerHealthyNow(), false);
    assert.equal(transitions().length, 1);
    assert.equal(probe.mock.callCount(), 1);
    assert.equal(client.destroy.calls.length, 0);
    assert.equal(f.login.calls.length, 1);
    probe.mock.restore();
    await f.advance(300000);
    await f.check();
    assert.equal(client.destroy.calls.length, 1);
});
