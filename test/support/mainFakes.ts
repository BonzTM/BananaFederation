import type { TestContext } from 'node:test';
import type { modules } from './platformFakes';
export const root = '../../src/';

type Replace = ReturnType<typeof modules>['replace'];

export function infrastructure(replace: Replace, healthUrl: string) {
    class Stub {}
    class Metrics {
        queueEnabled = { set: () => {} };
        healthPingMs = { set: () => {} };
    }
    replace(root + 'core/config/env', {
        FLUXER_HEALTH_URL: healthUrl,
        DISCORD_HEALTH_URL: healthUrl,
        MODULES: {},
    });
    replace(root + 'core/db/migrator', { initDatabase: async () => {} });
    replace(root + 'core/health/MetricsService', Metrics);
    replace(root + 'modules/archive', {});
    replace(root + 'modules/web', {});
    replace(root + 'modules/links', {
        CachedChannelLinkRepository: Stub,
        CachedGuildLinkRepository: Stub,
        CachedMessageLinkRepository: Stub,
        LinkService: Stub,
        DiscordStatsService: Stub,
        FluxerStatsService: Stub,
        DbStatsService: Stub,
    });
    for (const name of ['Channel', 'Guild', 'Message']) {
        const repo = 'Sequelize' + name + 'LinkRepository';
        replace(root + 'modules/links/db/sequelizerepos/' + repo, {
            [repo]: Stub,
        });
    }
    replace(root + 'modules/relay/WebhookService', { WebhookService: Stub });
    replace(root + 'core/platforms/entityResolver/DiscordEntityResolver', Stub);
    replace(root + 'core/platforms/entityResolver/FluxerEntityResolver', Stub);
}

// Let the startup and restart promise chains settle without advancing time.
export const settle = () =>
    new Promise<void>((resolve) => process.nextTick(resolve));

export function loadMain(t: TestContext, mocks: ReturnType<typeof modules>) {
    const previous = process.listeners('unhandledRejection');
    mocks.load(root + 'main');
    for (const listener of process.listeners('unhandledRejection')) {
        if (!previous.includes(listener))
            t.after(() => {
                process.off('unhandledRejection', listener);
            });
    }
}
