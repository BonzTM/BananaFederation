import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { modules } from '../support/platformFakes';
import { infrastructure, loadMain, root, settle } from '../support/mainFakes';

type Clients = {
    discordClient: object;
    fluxerClientRef: { current: object | null };
};
type Starter = { catchUp: object; extend?: object };

function startup(t: TestContext) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
    const mocks = modules(t);
    infrastructure(mocks.replace, '');
    const order: string[] = [];
    const runtime = moduleRuntime(t, mocks.replace, order);
    mocks.replace(root + 'core/db/migrator', {
        initDatabase: async () => {
            order.push('initDatabase');
        },
    });
    mocks.replace(root + 'modules/relay/MessageQueueService', class {});
    const platforms = starters(t, mocks.replace, order);
    loadMain(t, mocks);
    return {
        ...platforms,
        ...runtime,
        order,
        atConfigure: runtime.atConfigure(),
        logger: mocks.logger,
    };
}

function moduleRuntime(
    t: TestContext,
    replace: ReturnType<typeof modules>['replace'],
    order: string[]
) {
    const previous = process.listeners('unhandledRejection');
    const listeners = () =>
        process
            .listeners('unhandledRejection')
            .filter((fn) => !previous.includes(fn));
    let atConfigure: ReturnType<typeof listeners> = [];
    const configure = () => {
        atConfigure = listeners();
        order.push('configureModules');
        return bootstrap;
    };
    const extend = { commands: {} };
    const start = t.mock.fn<(clients: Clients) => Promise<void>>(async () => {
        order.push('bootstrap.start');
    });
    const bootstrap = {
        config: { enabled: true },
        discordExtension: () => extend,
        start,
        initDatabase: async () => {
            order.push('bootstrap.initDatabase');
        },
    };
    replace(root + 'wiring/moduleRuntime', {
        configureModules: configure,
        monitorRelay: () => order.push('monitorRelay'),
    });
    return { extend, start, listeners, atConfigure: () => atConfigure };
}

function starters(
    t: TestContext,
    replace: ReturnType<typeof modules>['replace'],
    order: string[]
) {
    const discordClient = { id: 'discord' };
    const fluxerClient = { id: 'fluxer' };
    let release!: () => void;
    const login = new Promise<void>((resolve) => {
        release = resolve;
    });
    const discord = t.mock.fn<(args: Starter) => Promise<object>>(async () => {
        order.push('startDiscordClient');
        return discordClient;
    });
    const fluxer = t.mock.fn<(args: Starter) => Promise<object>>(async () => {
        order.push('startFluxerClient');
        await login;
        return fluxerClient;
    });
    replace(root + 'wiring/discordEvents', discord);
    replace(root + 'wiring/fluxerEvents', fluxer);
    return {
        discordClient,
        fluxerClient,
        release,
        discord,
        fluxer,
        ...catchUpRuntime(t, replace, order),
    };
}

function catchUpRuntime(
    t: TestContext,
    replace: ReturnType<typeof modules>['replace'],
    order: string[]
) {
    const hooks = { discord: {}, fluxer: {} };
    const catchUp = t.mock.fn<(clients: Clients) => Promise<void>>(async () => {
        order.push('catchUp.start');
    });
    replace(root + 'modules/relay/catchUp/runtime', {
        configureCatchUp: () => ({ hooks, start: catchUp }),
    });
    return { hooks, catchUp };
}

it('waits for Fluxer login before starting modules, monitoring and catch-up with shared clients', async (t) => {
    const f = startup(t);
    await settle();
    const connecting = [
        'configureModules',
        'initDatabase',
        'bootstrap.initDatabase',
        'startDiscordClient',
        'startFluxerClient',
    ];
    assert.deepEqual(f.order, connecting);
    assert.equal(f.start.mock.callCount(), 0);
    const [discord] = f.discord.mock.calls[0].arguments;
    assert.equal(discord.extend, f.extend);
    assert.equal(discord.catchUp, f.hooks);
    assert.equal(f.fluxer.mock.calls[0].arguments[0].catchUp, f.hooks);
    f.release();
    await settle();
    assert.deepEqual(f.order, [
        ...connecting,
        'bootstrap.start',
        'monitorRelay',
        'catchUp.start',
    ]);
    const [addons] = f.start.mock.calls[0].arguments;
    const [catchUp] = f.catchUp.mock.calls[0].arguments;
    assert.equal(addons.discordClient, f.discordClient);
    assert.equal(catchUp.discordClient, f.discordClient);
    assert.equal(addons.fluxerClientRef.current, f.fluxerClient);
    assert.equal(catchUp.fluxerClientRef, addons.fluxerClientRef);
});

it('installs the rejection listener before configureModules and logs the original reason', async (t) => {
    const f = startup(t);
    f.release();
    await settle();
    assert.equal(f.atConfigure.length, 1);
    assert.deepEqual(f.listeners(), f.atConfigure);
    const reason = new Error('unhandled fixture');
    const before = f.logger.entries.length;
    f.atConfigure[0](reason, Promise.resolve());
    assert.equal(f.logger.entries[before].meta[0], reason);
    assert.deepEqual(f.logger.entries.slice(before), [
        {
            level: 'error',
            message: 'Unhandled promise rejection:',
            meta: [reason],
        },
    ]);
});
