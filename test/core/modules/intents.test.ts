import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GatewayIntentBits } from 'discord.js';
import type { ModulesConfig } from '../../../src/core/config/modules';
import {
    moduleDiscordIntents,
    moduleDiscordPartials,
    relayCommandAllowed,
} from '../../../src/core/modules/intents';

const OFF: ModulesConfig = {
    enabled: true,
    guildSync: false,
    history: false,
    identity: false,
    initialMode: 'dry-run',
    allowApply: false,
    excludedChannels: new Set(),
    warnings: [],
};

describe('addonDiscordIntents', () => {
    it('adds no intents when every add-on is off', () => {
        assert.deepEqual(moduleDiscordIntents(OFF), []);
    });

    it('never asks for the privileged Guild Members intent without identity', () => {
        const intents = moduleDiscordIntents({
            ...OFF,
            guildSync: true,
            history: true,
        });
        assert.ok(!intents.includes(GatewayIntentBits.GuildMembers));
        assert.ok(intents.includes(GatewayIntentBits.GuildExpressions));
    });

    it('asks for Guild Members and Direct Messages with identity', () => {
        const intents = moduleDiscordIntents({ ...OFF, identity: true });
        assert.ok(intents.includes(GatewayIntentBits.GuildMembers));
        assert.ok(intents.includes(GatewayIntentBits.DirectMessages));
        assert.ok(intents.includes(GatewayIntentBits.GuildModeration));
    });
});

describe('relayCommandAllowed', () => {
    it('keeps base commands out of DMs once add-ons ask for DMs', () => {
        const identity = moduleDiscordIntents({ ...OFF, identity: true });
        assert.equal(relayCommandAllowed(false, identity), false);
        assert.equal(relayCommandAllowed(true, identity), true);
    });

    it('leaves the relay unchanged when add-ons ask for no DMs', () => {
        assert.equal(relayCommandAllowed(false, []), true);
        assert.equal(relayCommandAllowed(true, []), true);
    });
});

describe('after failed add-on migrations', () => {
    it('asks for no extra intents or partials', () => {
        const all = { ...OFF, guildSync: true, history: true, identity: true };
        assert.deepEqual(moduleDiscordIntents(all, 'failed'), []);
        assert.deepEqual(moduleDiscordPartials(all, 'failed'), []);
        assert.ok(moduleDiscordIntents(all, 'ready').length > 0);
    });
});
