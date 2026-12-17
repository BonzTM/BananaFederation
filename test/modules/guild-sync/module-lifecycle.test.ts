import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import type { ModuleContext } from '../../../src/core/modules/host';
import type { GuildSyncDeps } from '../../../src/modules/guild-sync/module';
import { StoredFailureLedger } from '../../../src/modules/guild-sync/failures';
import {
    DEFAULT_SCHEDULE,
    SyncScheduler,
} from '../../../src/modules/guild-sync/scheduler';
import { modules } from '../../support/platformFakes';

const guild = '../../src/modules/guild-sync/';
type Replace = ReturnType<typeof modules>['replace'];
type Fault = 'listener' | 'load' | 'read';
type RecordStep = (step: string) => void;

function component(record: RecordStep, name: string) {
    return class {
        constructor() {
            record(name);
        }
        async stop(timeout?: number) {
            record(
                timeout === undefined
                    ? 'stop ' + name
                    : 'stop ' + name + ' ' + timeout
            );
            return true;
        }
    };
}

function subscription(record: RecordStep, name: string) {
    return () => {
        record('attach ' + name);
        return () => record('detach ' + name);
    };
}

type Changed = (id: string) => void;
interface Triggers {
    signal?: Changed;
    reset?: Changed;
    running?: Promise<void>;
}

function guildStore(record: RecordStep) {
    return class extends component(record, 'guild store') {
        async withLeaderLock(_holder: string, run: () => Promise<void>) {
            record('lock');
            await run();
            record('unlock');
            return { ran: true };
        }
        async pruneSnapshots() {
            record('prune snapshots');
        }
        async prunePlans() {
            record('prune plans');
        }
        async pruneTombstoned() {
            record('prune tombstones');
        }
    };
}

function stores(
    replace: Replace,
    record: RecordStep,
    fault: Fault | undefined,
    error: Error
) {
    replace(guild + 'store', {
        PostgresGuildSyncStore: guildStore(record),
    });
    class Counts extends component(record, 'count store') {
        async loadFailureCounts() {
            record('read counts');
            if (fault === 'read') throw error;
            return [];
        }
    }
    class Ledger extends StoredFailureLedger {
        constructor(
            ...args: ConstructorParameters<typeof StoredFailureLedger>
        ) {
            super(...args);
            record('ledger');
        }
        override async load() {
            record('load ledger');
            if (fault === 'load') throw error;
            await super.load();
            record('ledger ready');
        }
    }
    replace(guild + 'failureStore', { PostgresFailureCountStore: Counts });
    replace(guild + 'failures', { StoredFailureLedger: Ledger });
}

function cycleComponents(replace: Replace, record: RecordStep) {
    replace(guild + 'readers/discord', {
        DiscordGuildReader: component(record, 'Discord reader'),
    });
    replace(guild + 'readers/fluxer', {
        FluxerGuildReader: component(record, 'Fluxer reader'),
    });
    replace(guild + 'writers/fluxer', {
        FluxerGuildWriter: component(record, 'Fluxer writer'),
    });
    replace(guild + 'writers/discord', {
        DiscordThreadWriter: component(record, 'Discord writer'),
    });
    replace(guild + 'assets', {
        DiscordAssetSource: component(record, 'assets'),
    });
    replace(guild + 'notices', { NoticeBoard: component(record, 'notices') });
    replace(guild + 'notifier', {
        discordNoticeSender: () => record('notice sender'),
        discordStatusMessenger: () => record('status messenger'),
    });
}

function scheduledCycle(replace: Replace, record: RecordStep) {
    class Board extends component(record, 'board') {
        request(id: string) {
            record('request ' + id);
        }
        recordCycle(id: string, outcome: { status: string }) {
            record('result ' + id + ' ' + outcome.status);
        }
    }
    replace(guild + 'statusBoard', { StatusBoard: Board });
    replace(guild + 'cycle', {
        runCycle: async (link: { id: string }) => {
            record('cycle ' + link.id);
            return { status: 'planned', more: true };
        },
    });
    replace(guild + 'cycleGuard', {
        CycleBackoff: component(record, 'backoff'),
        guardCycle: async (
            name: string,
            _guard: unknown,
            run: () => Promise<unknown>
        ) => {
            record('guard ' + name);
            return { ok: true, value: await run() };
        },
    });
}

function threads(replace: Replace, record: RecordStep, triggers: Triggers) {
    class Resets extends component(record, 'resets') {
        constructor(options: { changed: Changed }) {
            super();
            triggers.reset = options.changed;
        }
    }
    replace(guild + '../threads', {
        PostgresThreadRecovery: component(record, 'recovery'),
        ThreadMirror: component(record, 'mirror'),
        PostgresParkedMessages: component(record, 'parked'),
        ThreadRelay: class extends component(record, 'relay') {
            async flush() {
                record('flush');
            }
        },
        listenToDiscordThreads: subscription(record, 'Discord threads'),
        listenToFluxerThreads: subscription(record, 'Fluxer threads'),
        listenToFluxerThreadSettings: subscription(record, 'Fluxer settings'),
        startThreadCatchUp: async () => record('catch-up'),
    });
    replace(guild + '../relay', { excludedLinks: () => record('exclusions') });
    replace(guild + 'threadResetJob', {
        ThreadResetRunner: Resets,
    });
}

function scheduler(replace: Replace, record: RecordStep, triggers: Triggers) {
    class Scheduler extends SyncScheduler {
        constructor(
            run: () => Promise<void>,
            options: typeof DEFAULT_SCHEDULE
        ) {
            super(() => (triggers.running = run()), options, {
                setInterval(fn, ms) {
                    record('interval ' + ms);
                    return setInterval(fn, ms);
                },
                setTimeout(fn, ms) {
                    record('timeout ' + ms);
                    return setTimeout(fn, ms);
                },
                clearInterval(handle) {
                    record('clear interval');
                    clearInterval(handle as NodeJS.Timeout);
                },
                clearTimeout(handle) {
                    record('clear timeout');
                    clearTimeout(handle as NodeJS.Timeout);
                },
            });
            record('scheduler');
        }
        override notify() {
            record('notify');
            super.notify();
        }
        override start() {
            record('start scheduler');
            super.start();
        }
        override stop() {
            record('stop scheduler');
            return super.stop();
        }
    }
    replace(guild + 'scheduler', {
        DEFAULT_SCHEDULE,
        SyncScheduler: Scheduler,
    });
}

function optionalFeatures(record: RecordStep, triggers: Triggers) {
    return {
        historyEnabled: true,
        identityEnabled: true,
        historyReady: () => record('history ready'),
        historyThreads: () => record('history threads'),
        historyTotals: () => record('history totals'),
        linkedMembers: () => record('members'),
        catchUp: { enabled: true },
        statusSignal: {
            listen: (fn: Changed) => {
                triggers.signal = fn;
                return subscription(record, 'signal')();
            },
        },
        threadReset: { attach: subscription(record, 'resets') },
    };
}

function discord(record: RecordStep, fault: Fault | undefined, error: Error) {
    const active = new Map<string, unknown>();
    return {
        emit(event: string) {
            const fn = active.get(event);
            assert.ok(typeof fn === 'function');
            fn();
        },
        on(event: string, listener: unknown) {
            record('on ' + event);
            if (fault === 'listener' && event === 'roleUpdate') throw error;
            assert.equal(active.has(event), false);
            active.set(event, listener);
        },
        off(event: string, listener: unknown) {
            record('off ' + event);
            if (active.has(event)) assert.equal(active.get(event), listener);
            active.delete(event);
        },
    };
}

function moduleContext(record: RecordStep) {
    return {
        logger: { warn: record },
        boundary: {
            run: async (
                name: string,
                task: string,
                run: () => Promise<unknown>
            ) => {
                record('boundary ' + name + ' ' + task);
                return { ok: true, value: await run() };
            },
            handler: (_name: string, task: string, fn: unknown) => {
                record('handler ' + task);
                return fn;
            },
        },
    } as unknown as ModuleContext;
}

function lifecycle(t: TestContext, enabled: boolean, fault?: Fault) {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
    const steps: string[] = [];
    const record = (step: string) => {
        steps.push(step);
    };
    const error = new Error('fixture failure');
    const { replace, load } = modules(t);
    stores(replace, record, fault, error);
    cycleComponents(replace, record);
    const triggers: Triggers = {};
    scheduledCycle(replace, record);
    threads(replace, record, triggers);
    scheduler(replace, record, triggers);
    const discordClient = discord(record, fault, error);
    const {
        createGuildSyncModule,
    }: typeof import('../../../src/modules/guild-sync/module') = load(
        guild + 'module'
    );
    const feature = createGuildSyncModule({
        discordClient,
        listGuildLinks: async () => {
            record('list links');
            return [{ id: 'one' }];
        },
        fluxerClientRef: { current: {} },
        links: {},
        historyEnabled: false,
        ...(enabled ? optionalFeatures(record, triggers) : {}),
    } as unknown as GuildSyncDeps);
    const context = moduleContext(record);
    assert.deepEqual(steps, []);
    return {
        steps,
        triggers,
        emit: discordClient.emit,
        error,
        start: () => feature.start(context),
        stop: () => feature.stop(),
    };
}

const loading = ['guild store', 'count store', 'ledger', 'load ledger'];
const loaded = [...loading, 'read counts', 'ledger ready'];
const readers = [
    'Discord reader',
    'Fluxer reader',
    'Fluxer writer',
    'Discord writer',
    'assets',
];
const relay = [
    'mirror',
    'parked',
    'exclusions',
    'relay',
    'attach Discord threads',
    'attach Fluxer threads',
];
const enabledSetup = [
    ...readers,
    'history ready',
    'history threads',
    'notice sender',
    'notices',
    'members',
    'recovery',
    'members',
    ...relay,
    'catch-up',
    'history totals',
    'status messenger',
    'board',
    'attach signal',
    'backoff',
    'scheduler',
    'resets',
    'attach resets',
    'handler event',
];
const disabledSetup = [
    ...readers,
    'notice sender',
    'notices',
    'recovery',
    ...relay,
    'status messenger',
    'board',
    'backoff',
    'scheduler',
    'handler event',
];
const registration = [
    'on channelCreate',
    'on channelUpdate',
    'on channelDelete',
    'on roleCreate',
    'on roleUpdate',
    'on roleDelete',
    'on emojiCreate',
    'on emojiUpdate',
    'on emojiDelete',
    'on stickerCreate',
    'on stickerUpdate',
    'on stickerDelete',
    'on guildUpdate',
    'on threadCreate',
    'on threadUpdate',
    'on threadDelete',
    'attach Fluxer settings',
    'start scheduler',
    'interval 600000',
    'notify',
    'timeout 10000',
];
const unregister = [
    'off channelCreate',
    'off channelUpdate',
    'off channelDelete',
    'off roleCreate',
    'off roleUpdate',
    'off roleDelete',
    'off emojiCreate',
    'off emojiUpdate',
    'off emojiDelete',
    'off stickerCreate',
    'off stickerUpdate',
    'off stickerDelete',
    'off guildUpdate',
    'off threadCreate',
    'off threadUpdate',
    'off threadDelete',
];
const stopRelay = [
    'detach Discord threads',
    'detach Fluxer threads',
    'stop relay 5000',
];
const stopResets = ['detach resets', 'stop resets'];
const stopTimers = [
    'stop scheduler',
    'clear interval',
    'clear timeout',
    'stop board',
];
const enabledStop = [
    ...unregister,
    'detach Fluxer settings',
    'detach signal',
    ...stopRelay,
    ...stopResets,
    ...stopTimers,
];
const disabledStop = [
    ...unregister,
    'detach Fluxer settings',
    ...stopRelay,
    ...stopTimers,
];

it('starts and stops with all optional features enabled', async (t) => {
    const { start, stop, steps } = lifecycle(t, true);
    await start();
    assert.deepEqual(steps, [...loaded, ...enabledSetup, ...registration]);
    await stop();
    assert.deepEqual(steps, [
        ...loaded,
        ...enabledSetup,
        ...registration,
        ...enabledStop,
    ]);
});

it('starts and stops with all optional features disabled', async (t) => {
    const { start, stop, steps } = lifecycle(t, false);
    await start();
    assert.deepEqual(steps, [...loaded, ...disabledSetup, ...registration]);
    await stop();
    assert.deepEqual(steps, [
        ...loaded,
        ...disabledSetup,
        ...registration,
        ...disabledStop,
    ]);
});

it('propagates registration failure and leaves partial cleanup to stop', async (t) => {
    const { start, stop, steps, error } = lifecycle(t, true, 'listener');
    await assert.rejects(start(), (e) => e === error);
    const partial = [
        ...loaded,
        ...enabledSetup,
        'on channelCreate',
        'on channelUpdate',
        'on channelDelete',
        'on roleCreate',
        'on roleUpdate',
    ];
    assert.deepEqual(steps, partial);
    await stop();
    assert.deepEqual(steps, [
        ...partial,
        ...unregister,
        'detach signal',
        ...stopRelay,
        ...stopResets,
        'stop board',
    ]);
});

it('propagates a rejected ledger load before attaching anything', async (t) => {
    const { start, stop, steps, error } = lifecycle(t, true, 'load');
    await assert.rejects(start(), (e) => e === error);
    assert.deepEqual(steps, loading);
    await stop();
    assert.deepEqual(steps, loading);
});

it('warns and continues with an empty ledger when the store read fails', async (t) => {
    const { start, stop, steps } = lifecycle(t, false, 'read');
    await start();
    await stop();
    assert.deepEqual(steps, [
        ...loading,
        'read counts',
        '[guild-sync] could not read saved failure counts: fixture failure',
        'ledger ready',
        ...disabledSetup,
        ...registration,
        ...disabledStop,
    ]);
});

it('does nothing on a second stop', async (t) => {
    const { start, stop, steps } = lifecycle(t, true);
    await start();
    await stop();
    const expected = [
        ...loaded,
        ...enabledSetup,
        ...registration,
        ...enabledStop,
    ];
    assert.deepEqual(steps, expected);
    await stop();
    assert.deepEqual(steps, expected);
});

it('does nothing when stopped before start', async (t) => {
    const { stop, steps } = lifecycle(t, true);
    await stop();
    assert.deepEqual(steps, []);
});

it('runs the scheduled cycle under the lock, flushes and schedules remaining work', async (t) => {
    const { start, stop, steps, triggers } = lifecycle(t, true);
    await start();
    const offset = steps.length;
    t.mock.timers.tick(10000);
    assert.ok(triggers.running);
    await triggers.running;
    assert.deepEqual(steps.slice(offset), [
        'clear timeout',
        'boundary guild-sync cycle',
        'guard run',
        'lock',
        'list links',
        'guard link one',
        'cycle one',
        'result one planned',
        'prune snapshots',
        'prune plans',
        'prune tombstones',
        'unlock',
        'flush',
        'notify',
        'timeout 10000',
    ]);
    await stop();
});

it('reschedules on a source event and requests status on reset and signal', async (t) => {
    const { start, stop, steps, triggers, emit } = lifecycle(t, true);
    await start();
    const offset = steps.length;
    emit('channelCreate');
    assert.ok(triggers.reset);
    triggers.reset('reset-link');
    assert.ok(triggers.signal);
    triggers.signal('signal-link');
    assert.deepEqual(steps.slice(offset), [
        'notify',
        'clear timeout',
        'timeout 10000',
        'request reset-link',
        'notify',
        'clear timeout',
        'timeout 10000',
        'request signal-link',
    ]);
    await stop();
});
