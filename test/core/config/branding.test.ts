import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildMetadata } from '../../../src/core/config/buildMetadata';
import { relayWebhookName } from '../../../src/core/platforms/relayWebhookName';

describe('BananaFederation build links', () => {
    const repo = 'https://github.com/BonzTM/BananaFederation';

    it('links explicit neutral build metadata', () => {
        assert.deepEqual(buildMetadata('ABCDEF1', repo + '.git'), {
            commit: 'abcdef1',
            repository: repo,
        });
        assert.deepEqual(buildMetadata(), { commit: null, repository: null });
        assert.deepEqual(buildMetadata('main', repo), {
            commit: null,
            repository: null,
        });
    });

    it('keeps unsafe URLs out of chat and the dashboard', () => {
        for (const url of [
            'https://user@example.invalid/owner/repo',
            'https://example.invalid/owner/../repo',
            'http://example.invalid/owner/repo',
            repo + '?q=test',
            repo + ')](https://example.invalid',
            'https://bad host/owner/repo',
            'https://999.999.999.999/owner/repo',
            repo + 'x'.repeat(513),
        ]) {
            assert.deepEqual(buildMetadata('1234567', url), {
                commit: '1234567',
                repository: null,
            });
        }
    });
});

describe('Relay webhook names', () => {
    it('identifies the other platform and local channel', () => {
        assert.equal(
            relayWebhookName('discord', '123'),
            'BananaFederation · Fluxer bridge for 123'
        );
        assert.equal(
            relayWebhookName('fluxer', '456'),
            'BananaFederation · Discord bridge for 456'
        );
        assert.throws(() => relayWebhookName('fluxer', '001'));
        assert.throws(() => relayWebhookName('discord', '@everyone'));
    });
});
