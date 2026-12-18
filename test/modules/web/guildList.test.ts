import assert from 'node:assert/strict';
import { it } from 'node:test';
import { guildList, managedGuilds } from '../../../src/modules/web/guildList';

function guild(id: string, permissions = '32') {
    return { id, name: 'member-' + id, permissions, icon: 'icon-' + id };
}

const managed = (rows: ReturnType<typeof guild>[]) =>
    managedGuilds(rows, (row) => row.permissions === '32');
const link = (id: string) => ({
    id,
    discordGuildId: 'd' + id,
    fluxerGuildId: 'f' + id,
    createdAt: new Date(0),
});

it('shows only managed pairs, keeps unlinked order and omits private fields', () => {
    const discord = {
        managed: managed([
            guild('d4'),
            guild('d1'),
            guild('d3', '0'),
            guild('d3'),
            guild('d2'),
        ]),
        live: new Map([['d1', { name: 'live' }]]),
    };
    const fluxer = {
        managed: managed([guild('f1', '0'), guild('f4'), guild('f5')]),
        live: undefined,
    };
    const view = guildList([link('1'), link('3'), link('5')], discord, fluxer);
    assert.deepEqual(
        view.linkedPairs.map((p) => p.guildLinkId),
        ['1', '5']
    );
    assert.deepEqual(view.linkedPairs[0].discord, {
        id: 'd1',
        name: 'member-d1',
        icon: 'icon-d1',
        botPresent: true,
    });
    assert.deepEqual(view.linkedPairs[0].fluxer, {
        id: 'f1',
        name: 'f1',
        icon: null,
        botPresent: false,
    });
    assert.deepEqual(
        view.unlinkedDiscordGuilds.map((g) => g.id),
        ['d4', 'd2']
    );
    assert.deepEqual(
        view.unlinkedFluxerGuilds.map((g) => g.id),
        ['f4']
    );
});
