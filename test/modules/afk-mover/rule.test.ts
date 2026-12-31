import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
    dueMembers,
    isDue,
    isIdle,
    type VoiceMember,
} from '../../../src/modules/afk-mover/rule';
import { AFK, GUILD, OTHER, ROOM, TIMEOUT, USER } from './fixtures';

const quiet = {
    mute: false,
    deaf: false,
    selfMute: false,
    selfDeaf: false,
    selfVideo: false,
    selfStream: false,
    watching: false,
};
const settings = {
    channelId: AFK,
    timeoutMs: TIMEOUT,
    excludedChannels: new Set([OTHER]),
};
const member = (changes: Partial<VoiceMember> = {}): VoiceMember => ({
    guildId: GUILD,
    userId: USER,
    idleSince: 0,
    channelIds: [ROOM],
    ...changes,
});

it('needs any one kind of mute or deafen', () => {
    assert.equal(isIdle(quiet), false);
    for (const flag of ['mute', 'deaf', 'selfMute', 'selfDeaf'])
        assert.equal(isIdle({ ...quiet, [flag]: true }), true, flag);
});

it('never counts a streamer, a camera or a viewer as idle', () => {
    for (const flag of ['selfStream', 'selfVideo', 'watching'])
        assert.equal(
            isIdle({ ...quiet, selfMute: true, selfDeaf: true, [flag]: true }),
            false,
            flag
        );
});

it('is due exactly at the timeout', () => {
    assert.equal(isDue(member(), settings, TIMEOUT - 1), false);
    assert.equal(isDue(member(), settings, TIMEOUT), true);
    assert.equal(isDue(member({ idleSince: null }), settings, TIMEOUT), false);
});

it('leaves members in the AFK channel, out of voice or in an excluded channel', () => {
    for (const channelIds of [[AFK], [], [OTHER], [ROOM, OTHER]])
        assert.equal(isDue(member({ channelIds }), settings, TIMEOUT), false);
    assert.equal(
        isDue(member({ channelIds: [AFK, ROOM] }), settings, TIMEOUT),
        true
    );
});

it('lists one community, longest idle first', () => {
    const members = [
        member({ userId: 'late', idleSince: 5 }),
        member({ userId: 'early', idleSince: 1 }),
        member({ userId: 'elsewhere', guildId: 'another' }),
    ];
    assert.deepEqual(
        dueMembers(members, GUILD, settings, TIMEOUT + 5).map((m) => m.userId),
        ['early', 'late']
    );
});
