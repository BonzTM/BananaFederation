import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseConfig } from '../../../src/core/config/config';
function parse(env: NodeJS.ProcessEnv) {
    return parseConfig(
        { BF_DISCORD_TOKEN: 'fake', BF_FLUXER_TOKEN: 'fake', ...env },
        () => assert.fail()
    );
}

const HOUR = 60 * 60_000;

describe('relay catch-up settings', () => {
    it('is on by default: 24 hours, 100 messages', () => {
        const result = parse({});
        assert.ok(result.ok);
        assert.deepEqual(result.config.CATCH_UP, {
            enabled: true,
            maxAgeMs: 24 * HOUR,
            maxMessages: 100,
        });
    });

    it('reads the switch and both limits', () => {
        const result = parse({
            BF_RELAY_CATCH_UP: 'yes',
            BF_RELAY_CATCH_UP_MAX_AGE_HOURS: '6',
            BF_RELAY_CATCH_UP_MAX_MESSAGES: '25',
        });
        assert.ok(result.ok);
        assert.deepEqual(result.config.CATCH_UP, {
            enabled: true,
            maxAgeMs: 6 * HOUR,
            maxMessages: 25,
        });
    });

    it('accepts the bounds: 1 to 168 hours, 1 to 100 messages', () => {
        for (const [hours, messages] of [
            ['1', '1'],
            ['168', '100'],
        ]) {
            const result = parse({
                BF_RELAY_CATCH_UP_MAX_AGE_HOURS: hours,
                BF_RELAY_CATCH_UP_MAX_MESSAGES: messages,
            });
            assert.equal(result.ok, true);
        }
    });

    it('refuses limits out of bounds or not whole numbers', () => {
        for (const bad of ['0', '169', '1.5', '-1', 'abc']) {
            const result = parse({
                BF_RELAY_CATCH_UP_MAX_AGE_HOURS: bad,
            });
            assert.equal(result.ok, false, bad);
        }
        for (const bad of ['0', '101', 'ten']) {
            const result = parse({
                BF_RELAY_CATCH_UP_MAX_MESSAGES: bad,
            });
            assert.equal(result.ok, false, bad);
        }
    });

    it('reports a bad switch at startup', () => {
        const result = parse({ BF_RELAY_CATCH_UP: 'maybe' });
        assert.ok(!result.ok);
        assert.deepEqual(result.problems, [
            'BF_RELAY_CATCH_UP must be one of true, 1, yes, false, 0, no',
        ]);
    });
    it('checks the limits while catch-up is off', () => {
        const result = parse({
            BF_RELAY_CATCH_UP: 'false',
            BF_RELAY_CATCH_UP_MAX_MESSAGES: '5000',
        });
        assert.ok(!result.ok);
        assert.deepEqual(result.problems, [
            'BF_RELAY_CATCH_UP_MAX_MESSAGES must be a whole number from 1 to 100',
        ]);
    });
});
