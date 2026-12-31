import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
    AfkMover,
    FIRST_PAUSE_MS,
    MAX_MOVES_PER_PASS,
    MAX_REFUSALS_IN_A_ROW,
    type AfkMode,
    type AfkTarget,
} from '../../../src/modules/afk-mover/mover';
import { VoiceTracker } from '../../../src/modules/afk-mover/tracker';
import { createRecordingLogger } from '../../support/fakes';
import {
    AFK,
    GUILD,
    MINUTE,
    OTHER,
    TIMEOUT,
    USER,
    clock,
    voice,
} from './fixtures';

const apiError = (statusCode: number, code: string, retryAfter?: number) =>
    Object.assign(new Error('secret body'), { statusCode, code, retryAfter });

function setup() {
    const time = clock();
    const tracker = new VoiceTracker(time.now);
    tracker.reset(true);
    const logger = createRecordingLogger();
    const moves: string[] = [];
    const counts: string[] = [];
    const state = {
        mode: 'apply' as AfkMode,
        target: {
            guildId: GUILD,
            builtInAfkChannelId: null,
        } as AfkTarget | null,
        movable: async () => true,
        move: async () => {},
    };
    const mover = new AfkMover({
        settings: {
            channelId: AFK,
            timeoutMs: TIMEOUT,
            excludedChannels: new Set([OTHER]),
            dryRun: false,
        },
        tracker,
        logger,
        now: time.now,
        ports: {
            target: async () => state.target,
            mode: async () => state.mode,
            movable: () => state.movable(),
            move: async (_guildId, userId) => {
                moves.push(userId);
                await state.move();
            },
            count: (outcome) => counts.push(outcome),
        },
    });
    const logs = () => logger.entries.map((e) => e.message).join('\n');
    return { time, tracker, mover, moves, counts, state, logs };
}

it('moves a muted idle member once after the timeout', async () => {
    const f = setup();
    f.tracker.apply(voice());
    f.time.advance(TIMEOUT - 1);
    await f.mover.pass();
    assert.deepEqual(f.moves, []);
    f.time.advance(1);
    assert.equal(await f.mover.pass(), false);
    await f.mover.pass();
    assert.deepEqual(f.moves, [USER]);
    assert.deepEqual(f.counts, ['moved']);
});

it('leaves a muted streamer, camera, viewer and AFK member alone', async () => {
    const f = setup();
    for (const [i, change] of [
        { self_stream: true },
        { self_video: true },
        { viewer_stream_keys: ['stream'] },
        { channel_id: AFK },
        { channel_id: OTHER },
        { self_mute: false },
    ].entries())
        f.tracker.apply(voice({ user_id: `u${i}`, ...change }));
    f.time.advance(10 * TIMEOUT);
    await f.mover.pass();
    assert.deepEqual(f.moves, []);
});

it('starts the timer when a stream stops, and again after an unmute', async () => {
    const f = setup();
    f.tracker.apply(voice({ self_stream: true }));
    f.time.advance(TIMEOUT);
    f.tracker.apply(voice());
    f.time.advance(TIMEOUT - MINUTE);
    f.tracker.apply(voice({ self_mute: false }));
    f.tracker.apply(voice());
    f.time.advance(TIMEOUT - MINUTE);
    await f.mover.pass();
    assert.deepEqual(f.moves, []);
    f.time.advance(MINUTE);
    await f.mover.pass();
    assert.deepEqual(f.moves, [USER]);
});

it('moves nobody while disconnected or straight after a reconnect', async () => {
    const f = setup();
    f.tracker.apply(voice());
    f.time.advance(TIMEOUT);
    f.tracker.disconnected();
    await f.mover.pass();
    f.tracker.resumed();
    await f.mover.pass();
    assert.deepEqual(f.moves, []);
    f.time.advance(TIMEOUT);
    await f.mover.pass();
    assert.deepEqual(f.moves, [USER]);
});

it('only logs in dry run, once per timeout', async () => {
    const f = setup();
    f.state.mode = 'dry-run';
    f.tracker.apply(voice());
    f.time.advance(TIMEOUT);
    await f.mover.pass();
    await f.mover.pass();
    assert.deepEqual(f.moves, []);
    assert.deepEqual(f.counts, ['dry_run']);
    assert.match(f.logs(), /would move member/);
});

it('does nothing in read-only mode', async () => {
    const f = setup();
    f.state.mode = 'read-only';
    f.tracker.apply(voice());
    f.time.advance(TIMEOUT);
    await f.mover.pass();
    assert.deepEqual([f.moves, f.counts], [[], []]);
});

it('checks the member again after the lookups', async () => {
    const f = setup();
    f.tracker.apply(voice());
    f.time.advance(TIMEOUT);
    f.state.movable = async () => {
        f.tracker.apply(voice({ self_mute: false }));
        return true;
    };
    await f.mover.pass();
    assert.deepEqual(f.moves, []);
});

it('never moves a bot or a stage member', async () => {
    const f = setup();
    f.state.movable = async () => false;
    f.tracker.apply(voice());
    f.time.advance(TIMEOUT);
    await f.mover.pass();
    assert.deepEqual(f.moves, []);
});

it('bounds each pass and reports that more are due', async () => {
    const f = setup();
    for (let i = 0; i <= MAX_MOVES_PER_PASS; i++)
        f.tracker.apply(voice({ user_id: `u${i}` }));
    f.time.advance(TIMEOUT);
    assert.equal(await f.mover.pass(), true);
    assert.equal(f.moves.length, MAX_MOVES_PER_PASS);
    assert.equal(await f.mover.pass(), false);
    assert.equal(f.moves.length, MAX_MOVES_PER_PASS + 1);
});

it('gives one refused member a new timeout without stopping the others', async () => {
    const f = setup();
    let first = true;
    f.state.move = async () => {
        if (!first) return;
        first = false;
        throw apiError(403, 'MISSING_PERMISSIONS');
    };
    f.tracker.apply(voice({ user_id: 'u1' }));
    f.tracker.apply(voice({ user_id: 'u2' }));
    f.time.advance(TIMEOUT);
    await f.mover.pass();
    await f.mover.pass();
    assert.deepEqual(f.moves, ['u1', 'u2']);
    assert.deepEqual(f.counts, ['failed', 'moved']);
    assert.doesNotMatch(f.logs(), /Paused|secret body/);
});

it('pauses for longer each time while every move is refused', async () => {
    const f = setup();
    f.state.move = async () => {
        throw apiError(403, 'MISSING_PERMISSIONS');
    };
    for (let i = 0; i < 5; i++) f.tracker.apply(voice({ user_id: `u${i}` }));
    f.time.advance(TIMEOUT);
    assert.equal(await f.mover.pass(), false);
    assert.equal(f.moves.length, MAX_REFUSALS_IN_A_ROW);
    assert.match(f.logs(), /Move Members.* Paused for 1 minutes/);
    f.time.advance(FIRST_PAUSE_MS - 1);
    await f.mover.pass();
    assert.equal(f.moves.length, MAX_REFUSALS_IN_A_ROW);
    f.time.advance(1);
    await f.mover.pass();
    assert.equal(f.moves.length, MAX_REFUSALS_IN_A_ROW + 1);
    assert.match(f.logs(), /Paused for 2 minutes/);
});

it('stops at the first rate limit and waits as long as Fluxer asks', async () => {
    const f = setup();
    f.state.move = async () => {
        throw apiError(429, 'RATE_LIMITED', 600);
    };
    f.tracker.apply(voice({ user_id: 'u1' }));
    f.tracker.apply(voice({ user_id: 'u2' }));
    f.time.advance(TIMEOUT);
    await f.mover.pass();
    f.time.advance(600_000 - 1);
    await f.mover.pass();
    assert.deepEqual(f.moves, ['u1']);
    f.state.move = async () => {};
    f.time.advance(1);
    await f.mover.pass();
    assert.deepEqual(f.moves, ['u1', 'u2']);
});

it('drops a member Fluxer no longer has in voice', async () => {
    const f = setup();
    f.state.move = async () => {
        throw apiError(400, 'USER_NOT_IN_VOICE');
    };
    f.tracker.apply(voice());
    f.time.advance(TIMEOUT);
    await f.mover.pass();
    assert.equal(f.tracker.get(GUILD, USER), null);
    assert.deepEqual(f.counts, []);
});

it('pauses when the AFK channel check fails', async () => {
    const f = setup();
    let checks = 0;
    Object.defineProperty(f.state, 'target', {
        get: () => {
            checks++;
            throw new Error('BF_AFK_CHANNEL_ID is not a Fluxer voice channel');
        },
    });
    await f.mover.pass();
    await f.mover.pass();
    assert.equal(checks, 1);
    assert.match(f.logs(), /not a Fluxer voice channel/);
});

it('warns once while the community has a built-in AFK channel', async () => {
    const f = setup();
    f.state.target = { guildId: GUILD, builtInAfkChannelId: OTHER };
    await f.mover.pass();
    await f.mover.pass();
    assert.equal(f.logs().match(/built-in AFK channel/g)?.length, 1);
});

it('makes no move after a stop', async () => {
    const f = setup();
    f.tracker.apply(voice());
    f.time.advance(TIMEOUT);
    f.mover.stop();
    await f.mover.pass();
    assert.deepEqual(f.moves, []);
});
