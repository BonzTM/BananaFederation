import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import * as discord from 'discord.js';
import * as fluxer from '@fluxerjs/core';
import { Gateway, modules, recorder } from '../support/platformFakes';
import { message } from '../support/platformEvents';

function fakePlatforms(t: TestContext) {
    const { replace, load } = modules(t);
    replace('discord.js', { ...discord, Client: Gateway });
    replace('@fluxerjs/core', { ...fluxer, Client: Gateway });
    replace('../../src/core/config/env', {
        COMMAND_PREFIX: '!b ',
        DISABLE_MESSAGE_QUEUE: true,
        CATCH_UP: { enabled: false },
        MODULES: {},
    });
    replace(
        '../../src/core/health/MetricsService',
        class {
            queueEnabled = { set: () => {} };
            recoveryEnabled = { set: () => {} };
        }
    );
    return load;
}

async function gateways(t: TestContext) {
    const load = fakePlatforms(t);
    const { createServices }: typeof import('../../src/wiring/services') = load(
        '../../src/wiring/services'
    );
    const services = createServices();
    const create = recorder(undefined);
    t.mock.method(services.linkService, 'createGuildLink', create);
    t.mock.method(services.linkService, 'canPreviewGuild', async () => true);
    for (const resolver of [
        services.discordEntityResolver,
        services.fluxerEntityResolver,
    ]) {
        t.mock.method(resolver, 'fetchGuild', async () => ({ name: 'North' }));
    }
    const args = { ...services, catchUp: services.catchUp.hooks };
    const clients: Gateway[] = [];
    for (const side of ['discord', 'fluxer']) {
        const client = await load(
            '../../src/wiring/' + side + 'Events'
        ).default(args);
        assert.ok(client instanceof Gateway);
        clients.push(client);
    }
    return { clients, create };
}

async function link(client: Gateway, guildId: string, args: string) {
    const fetch = async () => ({ permissions: { has: () => true } });
    const guild = { members: { fetch }, fetchMember: fetch };
    const input = message({ isTextBased: () => false }, '!b link ' + args);
    await client.send('messageCreate', {
        ...input,
        guildId,
        guild,
        resolveGuild: async () => guild,
    });
    return JSON.stringify(input.reply.calls);
}

it('accepts server link codes across the registered gateways in both directions', async (t) => {
    const {
        clients: [discord, fluxer],
        create,
    } = await gateways(t);
    for (const [from, source, to, target] of [
        [discord, '11', fluxer, '22'],
        [fluxer, '22', discord, '11'],
    ] as const) {
        const prompt = await link(from, source, target);
        const code = /link accept ([A-Z2-9]{8})/.exec(prompt)?.[1];
        assert.ok(code, prompt);
        assert.match(await link(to, target, 'accept ' + code), /now bridged/);
    }
    assert.deepEqual(create.calls, [
        ['11', '22'],
        ['11', '22'],
    ]);
});
