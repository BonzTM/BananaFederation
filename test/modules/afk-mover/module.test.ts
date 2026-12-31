import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { ChannelType, Events, type Client } from '@fluxerjs/core';
import type { Sequelize } from 'sequelize';
import type { ModuleContext } from '../../../src/core/modules/host';
import { IsolationBoundary } from '../../../src/core/modules/isolation';
import { ModeController } from '../../../src/core/modules/mode';
import { createVoiceListener } from '../../../src/modules/afk-mover/listen';
import {
    afkPorts,
    createAfkMoverModule,
} from '../../../src/modules/afk-mover/module';
import { VoiceTracker } from '../../../src/modules/afk-mover/tracker';
import { createRecordingLogger } from '../../support/fakes';
import { Gateway } from '../../support/platformFakes';
import { AFK, GUILD, OTHER, ROOM, TIMEOUT, USER, voice } from './fixtures';

const STAGE = 13;
const link = { id: 'link', discordGuildId: 'd', fluxerGuildId: GUILD };

function setup(
    options: {
        dryRun?: boolean;
        allowApply?: boolean;
        settings?: object;
        links?: (typeof link)[];
        bot?: boolean;
    } = {}
) {
    const requests: unknown[][] = [];
    const types: Record<string, number> = {
        [AFK]: ChannelType.GuildVoice,
        [ROOM]: ChannelType.GuildVoice,
        [OTHER]: STAGE,
    };
    const client = {
        isReady: () => true,
        channels: {
            resolve: async (id: string) => ({
                id,
                type: types[id],
                guildId: GUILD,
            }),
        },
        guilds: new Map([
            [
                GUILD,
                {
                    afkChannelId: OTHER,
                    members: {
                        resolve: async () => ({
                            user: { bot: options.bot ?? false },
                        }),
                    },
                },
            ],
        ]),
        rest: {
            patch: async (route: string, { body }: { body: unknown }) => {
                requests.push([route, body]);
            },
        },
    } as unknown as Client;
    const row = {
        guildLinkId: link.id,
        mode: 'apply',
        direction: 'discord-to-fluxer',
        killSwitch: false,
        enforceDrift: false,
        adminChannelId: null,
        shrinkPercent: 20,
        shrinkMinObjects: 5,
        confirmChecks: 3,
        confirmMinutes: 30,
        gracePeriodDays: 7,
        deleteBudgetPerCycle: 5,
        deleteBudgetPerDay: 20,
        writeCapPerCycle: 50,
        ...options.settings,
    };
    const logger = createRecordingLogger();
    const mode = new ModeController('dry-run');
    const context: ModuleContext = {
        mode,
        logger,
        boundary: new IsolationBoundary(mode, logger),
        allowApply: options.allowApply ?? true,
    };
    const tracker = new VoiceTracker(Date.now);
    const deps = {
        fluxerClientRef: { current: client },
        sequelize: { query: async () => [row] } as unknown as Sequelize,
        listGuildLinks: async () => options.links ?? [link],
        tracker,
        settings: {
            channelId: AFK,
            timeoutMs: TIMEOUT,
            excludedChannels: new Set<string>(),
            dryRun: options.dryRun ?? false,
        },
    };
    const ports = afkPorts(deps, context, new AbortController().signal);
    return { deps, context, tracker, ports, requests, types, mode, logger };
}

it('applies only when the environment, the link and the add-on all allow it', async () => {
    assert.equal(await setup().ports.mode(GUILD), 'apply');
    for (const options of [
        { dryRun: true },
        { allowApply: false },
        { settings: { mode: 'dry-run' } },
    ])
        assert.equal(await setup(options).ports.mode(GUILD), 'dry-run');
    for (const settings of [{ killSwitch: true }, { mode: 'read-only' }])
        assert.equal(await setup({ settings }).ports.mode(GUILD), 'read-only');
    const tripped = setup();
    tripped.mode.tripReadOnly('test');
    assert.equal(await tripped.ports.mode(GUILD), 'read-only');
});

it('refuses an AFK channel in an unlinked community or of another type', async () => {
    await assert.rejects(setup({ links: [] }).ports.mode(GUILD), /link/);
    const f = setup();
    assert.deepEqual(await f.ports.target(), {
        guildId: GUILD,
        builtInAfkChannelId: OTHER,
    });
    f.types[AFK] = STAGE;
    await assert.rejects(f.ports.target(), /not a Fluxer voice channel/);
});

it('moves people out of voice channels, not bots or stage members', async () => {
    const member = {
        guildId: GUILD,
        userId: USER,
        idleSince: 0,
        channelIds: [ROOM],
    };
    assert.equal(await setup().ports.movable(member), true);
    assert.equal(await setup({ bot: true }).ports.movable(member), false);
    assert.equal(
        await setup().ports.movable({ ...member, channelIds: [ROOM, OTHER] }),
        false
    );
});

function enableTimers(t: TestContext) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
}
const settle = async () => {
    for (let i = 0; i < 50; i++) await Promise.resolve();
};

it('moves a member seen before the add-on started, then stops cleanly', async (t) => {
    enableTimers(t);
    const f = setup();
    const gateway = new Gateway({});
    createVoiceListener(f.tracker)(gateway as unknown as Client);
    await gateway.send(Events.ShardReady, 0);
    await gateway.send(Events.VoiceStatesSync, {
        guildId: GUILD,
        voiceStates: [voice()],
    });
    const addon = createAfkMoverModule(f.deps);
    await addon.start(f.context);
    t.mock.timers.tick(15_000);
    await settle();
    assert.deepEqual(f.requests, []);
    t.mock.timers.tick(TIMEOUT);
    await settle();
    assert.deepEqual(f.requests, [
        [`/guilds/${GUILD}/members/${USER}`, { channel_id: AFK }],
    ]);
    await addon.stop();
    t.mock.timers.tick(10 * TIMEOUT);
    await settle();
    assert.equal(f.requests.length, 1);
});

it('follows a restarted client and ignores the old one', async () => {
    const tracker = new VoiceTracker(Date.now);
    const listen = createVoiceListener(tracker);
    const [old, next] = [new Gateway({}), new Gateway({})];
    listen(old as unknown as Client);
    await old.send(Events.ShardReady, 0);
    await old.send(Events.VoiceStateUpdate, voice());
    assert.equal(tracker.members(GUILD).length, 1);
    listen(next as unknown as Client);
    assert.equal(tracker.ready, false);
    assert.deepEqual(tracker.members(GUILD), []);
    await next.send(Events.ShardReady, 0);
    await old.send(Events.ShardDisconnect, 0, 1000);
    await old.send(Events.VoiceStateUpdate, voice());
    assert.equal(tracker.ready, true);
    assert.deepEqual(tracker.members(GUILD), []);
    await next.send(Events.VoiceStateUpdate, voice());
    await next.send(Events.ShardDisconnect, 0, 1000);
    assert.equal(tracker.ready, false);
    await next.send(Events.ShardResumed, 0);
    assert.equal(tracker.ready, true);
    await next.send(Events.GuildUnavailable, { id: GUILD });
    assert.deepEqual(tracker.members(GUILD), []);
});
