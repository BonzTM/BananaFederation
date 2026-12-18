import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { Events, GatewayIntentBits, Partials } from 'discord.js';
import type { Client as DiscordClient } from 'discord.js';
import type { Sequelize } from 'sequelize';
import type { ModulesConfig } from '../../../src/core/config/modules';
import type {
    FeatureModule,
    ModuleContext,
} from '../../../src/core/modules/host';
import {
    moduleDiscordIntents,
    moduleDiscordPartials,
} from '../../../src/core/modules/intents';
import { IsolationBoundary } from '../../../src/core/modules/isolation';
import { ModeController } from '../../../src/core/modules/mode';
import {
    createRelayExtras,
    withRelayExtras,
    type RelayExtras,
} from '../../../src/modules/relay/module';
import type { FidelityRef } from '../../../src/modules/relay';
import DiscordMessageTransformer from '../../../src/modules/relay/messageTransformer/DiscordMessageTransformer';
import FluxerMessageTransformer from '../../../src/modules/relay/messageTransformer/FluxerMessageTransformer';
import { discordMessage, FakePorts, fluxerMessage } from './fidelity-fakes';
import { createRecordingLogger } from '../../support/fakes';

const OFF: ModulesConfig = {
    enabled: true,
    guildSync: false,
    history: false,
    identity: false,
    initialMode: 'dry-run',
    allowApply: false,
    excludedChannels: new Set(),
};

describe('add-on intents and partials for live reactions', () => {
    it('asks for reactions and their partials only with guild-sync', () => {
        assert.ok(
            !moduleDiscordIntents(OFF).includes(
                GatewayIntentBits.GuildMessageReactions
            )
        );
        assert.deepEqual(moduleDiscordPartials(OFF), []);
        const on = { ...OFF, guildSync: true };
        assert.ok(
            moduleDiscordIntents(on).includes(
                GatewayIntentBits.GuildMessageReactions
            )
        );
        assert.deepEqual(moduleDiscordPartials(on), [
            Partials.Reaction,
            Partials.User,
        ]);
    });
});

function context(): ModuleContext {
    const mode = new ModeController('dry-run');
    const logger = createRecordingLogger();
    return {
        mode,
        boundary: new IsolationBoundary(mode, logger),
        logger,
        allowApply: false,
    };
}

function recorder(log: string[], name: string, failStart = false) {
    return {
        name,
        async start() {
            log.push(`${name} start`);
            if (failStart) throw new Error(`${name} failed`);
        },
        async stop() {
            log.push(`${name} stop`);
        },
    };
}

describe('withRelayExtras', () => {
    it('starts after and stops before the add-on it rides on', async () => {
        const log: string[] = [];
        const addon = withRelayExtras(
            recorder(log, 'guild-sync'),
            recorder(log, 'extras')
        );
        assert.equal(addon.name, 'guild-sync');
        await addon.start(context());
        await addon.stop();
        assert.deepEqual(log, [
            'guild-sync start',
            'extras start',
            'extras stop',
            'guild-sync stop',
        ]);
    });

    it('stops the add-on again when the extras fail to start', async () => {
        const log: string[] = [];
        const addon = withRelayExtras(
            recorder(log, 'guild-sync'),
            recorder(log, 'extras', true)
        );
        await assert.rejects(addon.start(context()), /extras failed/);
        assert.deepEqual(log, [
            'guild-sync start',
            'extras start',
            'guild-sync stop',
        ]);
    });

    it('stops the add-on even when stopping the extras fails', async () => {
        const log: string[] = [];
        const extras: RelayExtras = {
            start: async () => undefined,
            stop: async () => {
                throw new Error('stuck');
            },
        };
        const inner: FeatureModule = recorder(log, 'guild-sync');
        const addon = withRelayExtras(inner, extras);
        await addon.start(context());
        await assert.rejects(addon.stop(), /stuck/);
        assert.deepEqual(log, ['guild-sync start', 'guild-sync stop']);
    });
});

describe('createRelayExtras', () => {
    it('listens on Discord while started and detaches on stop', async (t) => {
        const discord = new EventEmitter();
        const factory = t.mock.fn(() => new FakePorts());
        const extras = createRelayExtras(
            {
                fidelityRef: { current: null },
                discordClient: discord as unknown as DiscordClient,
                fluxerClientRef: { current: null },
                sequelize: {} as Sequelize,
                lookups: {
                    bridgedMessage: async () => null,
                    guildEmoji: async () => null,
                },
            },
            factory
        );
        assert.equal(factory.mock.callCount(), 0);
        await extras.start(context());
        assert.equal(factory.mock.callCount(), 1);
        for (const event of [
            Events.MessageReactionAdd,
            Events.MessageReactionRemove,
            Events.MessageReactionRemoveEmoji,
            Events.MessageUpdate,
        ]) {
            assert.equal(discord.listenerCount(event), 1, event);
        }
        await extras.stop();
        assert.equal(discord.eventNames().length, 0);
    });
});

function renderingExtras(fidelityRef: FidelityRef) {
    return createRelayExtras(
        {
            fidelityRef,
            discordClient: new EventEmitter() as unknown as DiscordClient,
            fluxerClientRef: { current: null },
            sequelize: {} as Sequelize,
            lookups: {
                bridgedMessage: async () => null,
                guildEmoji: async () => null,
            },
        },
        () => new FakePorts()
    );
}

it('switches both live transformers only for the running bridge', async () => {
    const ref: FidelityRef = { current: null };
    const extras = renderingExtras(ref);
    const discord = new DiscordMessageTransformer(ref);
    const fluxer = new FluxerMessageTransformer(ref);
    const other = new DiscordMessageTransformer({ current: null });
    const d = discordMessage({ content: '<@101>' });
    const f = fluxerMessage({ content: '<@201>' });
    const render = async () => [
        (await discord.transformMessage(d)).content,
        (await fluxer.transformMessage(f)).content,
        (await other.transformMessage(d)).content,
    ];
    const plain = ['@alice', '@\u200balice', '@alice'];
    assert.deepEqual(await render(), plain);
    await extras.start(context());
    assert.deepEqual(await render(), ['<@201>', '<@101>', '@alice']);
    await extras.stop();
    assert.deepEqual(await render(), plain);
});

it('a new Fluxer transformer sees active fidelity in read-only mode until extras stop', async () => {
    const ref: FidelityRef = { current: null };
    const extras = renderingExtras(ref);
    const ctx = context();
    ctx.mode.tripReadOnly('test');
    await extras.start(ctx);
    const restarted = new FluxerMessageTransformer(ref);
    const message = fluxerMessage({ content: '<@201>' });
    assert.equal((await restarted.transformMessage(message)).content, '<@101>');
    await extras.stop();
    assert.equal(
        (await restarted.transformMessage(message)).content,
        '@\u200balice'
    );
});
