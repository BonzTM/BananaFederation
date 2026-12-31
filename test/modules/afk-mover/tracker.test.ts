import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
    CLOSED_CONNECTION_TTL_MS,
    VoiceTracker,
} from '../../../src/modules/afk-mover/tracker';
import { AFK, GUILD, MINUTE, OTHER, USER, clock, voice } from './fixtures';

function setup() {
    const time = clock();
    const tracker = new VoiceTracker(time.now);
    tracker.reset(true);
    const since = () => tracker.get(GUILD, USER)?.idleSince ?? null;
    return { time, tracker, since };
}

it('keeps the timer while the condition holds and clears it on any break', () => {
    const { time, tracker, since } = setup();
    tracker.apply(voice());
    const start = time.now();
    time.advance(MINUTE);
    tracker.apply(voice({ self_deaf: true }));
    assert.equal(since(), start);
    for (const active of [
        { self_mute: false },
        { self_stream: true },
        { self_video: true },
        { viewer_stream_keys: ['stream'] },
    ]) {
        tracker.apply(voice(active));
        assert.equal(since(), null, JSON.stringify(active));
        time.advance(MINUTE);
        tracker.apply(voice());
        assert.equal(since(), time.now());
    }
});

it('starts again when the member changes channel', () => {
    const { time, tracker, since } = setup();
    tracker.apply(voice({ channel_id: AFK }));
    time.advance(60 * MINUTE);
    tracker.apply(voice());
    assert.equal(since(), time.now());
    time.advance(MINUTE);
    tracker.apply(voice({ channel_id: OTHER }));
    assert.equal(since(), time.now());
});

it('ignores a state older than the last one of the same connection', () => {
    const { tracker, since } = setup();
    tracker.apply(voice({ version: 5, self_mute: false }));
    tracker.apply(voice({ version: 4 }));
    assert.equal(since(), null);
    tracker.apply(voice({ version: 6 }));
    assert.notEqual(since(), null);
    // Another connection counts its own versions.
    tracker.apply(voice({ connection_id: 'c2', version: 1, self_mute: false }));
    assert.equal(since(), null);
});

it('does not bring back a member from an update older than their leave', () => {
    const { time, tracker } = setup();
    tracker.apply(voice({ version: 2 }));
    tracker.apply(voice({ version: 4, channel_id: null }));
    tracker.apply(voice({ version: 3 }));
    assert.deepEqual(tracker.get(GUILD, USER)?.channelIds, []);
    time.advance(CLOSED_CONNECTION_TTL_MS);
    tracker.prune();
    assert.equal(tracker.get(GUILD, USER), null);
});

it('counts a member as idle only while all their connections are', () => {
    const { time, tracker, since } = setup();
    tracker.apply(voice());
    tracker.apply(voice({ connection_id: 'c2', self_mute: false }));
    assert.equal(since(), null);
    time.advance(60 * MINUTE);
    // Closing the active connection starts the timer, not the old one.
    tracker.apply(voice({ connection_id: 'c2', channel_id: null }));
    assert.equal(since(), time.now());
});

it('replaces a community from a snapshot and restarts its timers', () => {
    const { time, tracker, since } = setup();
    tracker.apply(voice({ version: 9 }));
    tracker.apply(voice({ user_id: 'gone' }));
    time.advance(60 * MINUTE);
    tracker.sync(GUILD, [voice({ version: 1 })]);
    assert.equal(since(), time.now());
    assert.equal(tracker.get(GUILD, 'gone'), null);
});

it('restarts timers after a resume and drops everything on a new session', () => {
    const { time, tracker, since } = setup();
    tracker.apply(voice());
    time.advance(60 * MINUTE);
    tracker.disconnected();
    assert.equal(tracker.ready, false);
    tracker.resumed();
    assert.equal(tracker.ready, true);
    assert.equal(since(), time.now());
    tracker.reset(true);
    assert.deepEqual(tracker.members(GUILD), []);
});

it('forgets a member whose state it cannot read', () => {
    const { tracker } = setup();
    tracker.apply(voice());
    tracker.apply(voice({ self_stream: undefined }));
    tracker.apply(null);
    assert.equal(tracker.get(GUILD, USER), null);
    assert.equal(tracker.takeUnreadable(), 2);
    assert.equal(tracker.takeUnreadable(), 0);
});

it('ignores private calls', () => {
    const { tracker } = setup();
    tracker.apply(voice({ guild_id: null }));
    assert.equal(tracker.takeUnreadable(), 0);
    assert.deepEqual(tracker.members(GUILD), []);
});
