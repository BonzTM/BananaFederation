import { Client as FluxerClient, Events } from '@fluxerjs/core';
import { ActivityType, Client as DiscordClient } from 'discord.js';
import {
    isFluxerApiBlockError,
    isFluxerApiBlocked,
    markFluxerApiBlocked,
    markFluxerApiOk,
} from '../utils/fluxerApiGuard';
import { responseJson } from '../utils/responseJson';
import MetricsService from './MetricsService';

interface HealthLogger {
    info(text: string): void;
    warn(text: string): void;
    error(text: string): void;
}

interface HealthStatus {
    healthy: boolean;
    message?: string;
}

export default class HealthCheckService {
    private readonly discordPushUrl: string | null;
    private readonly fluxerPushUrl: string | null;
    private discordClient: DiscordClient | null = null;
    private fluxerClient: FluxerClient | null = null;
    private metricsService: MetricsService | null = null;
    private lastDiscordHealthy: boolean | null = null;
    private lastFluxerHealthy: boolean | null = null;
    private onDiscordRecovered: (() => void) | null = null;
    private onFluxerRecovered: (() => void) | null = null;
    private readonly disconnected = new Set<number>();
    private readonly disconnect = (id: number) => {
        this.disconnected.add(id);
    };
    private readonly resume = (id: number) => {
        this.disconnected.delete(id);
    };
    private discordAt = 0;
    private fluxerAt = 0;
    private checkingDiscord = false;
    private checkingFluxer = false;
    private fluxerConsecutiveDowns = 0;
    private onFluxerDown: ((count: number) => void) | null = null;

    constructor(
        discordPushUrl: string | null,
        fluxerPushUrl: string | null,
        private readonly logger: HealthLogger,
        private readonly request: typeof fetch = fetch
    ) {
        this.discordPushUrl = discordPushUrl;
        this.fluxerPushUrl = fluxerPushUrl;
    }

    public setMetricsService(metricsService: MetricsService) {
        this.metricsService = metricsService;
    }

    public setDiscordClient(client: DiscordClient) {
        this.discordAt = 0;
        this.discordClient = client;
    }

    public setFluxerClient(client: FluxerClient) {
        this.fluxerClient?.off(Events.ShardDisconnect, this.disconnect);
        this.fluxerClient?.off(Events.ShardResumed, this.resume);
        this.fluxerClient?.off(Events.ShardReady, this.resume);
        this.disconnected.clear();
        this.fluxerAt = 0;
        this.fluxerClient = client;
        client.on(Events.ShardDisconnect, this.disconnect);
        client.on(Events.ShardResumed, this.resume);
        client.on(Events.ShardReady, this.resume);
    }

    private fluxerConnected() {
        return (
            this.disconnected.size === 0 &&
            !!this.fluxerClient?.isReady() &&
            !isFluxerApiBlocked()
        );
    }

    // isReady alone can stay true across a Fluxer shard disconnect.
    public gateways(now: number) {
        const recent = (at: number) => at > 0 && now >= at && now - at < 90000;
        return {
            discord:
                !!this.discordClient?.isReady() &&
                this.discordClient.ws.status === 0 &&
                (!this.discordPushUrl ||
                    (this.lastDiscordHealthy === true &&
                        recent(this.discordAt))),
            fluxer:
                this.fluxerConnected() &&
                (!this.fluxerPushUrl ||
                    (this.lastFluxerHealthy === true && recent(this.fluxerAt))),
        };
    }

    public setOnDiscordRecovered(cb: () => void) {
        this.onDiscordRecovered = cb;
    }

    public setOnFluxerRecovered(cb: () => void) {
        this.onFluxerRecovered = cb;
    }

    public setOnFluxerDown(cb: (count: number) => void) {
        this.onFluxerDown = cb;
    }

    public resetFluxerDownCount() {
        this.fluxerConsecutiveDowns = 0;
    }

    private async checkDiscordHealth(): Promise<HealthStatus> {
        if (!this.discordClient)
            return {
                healthy: false,
                message: 'Discord client not initialized',
            };
        try {
            if (this.discordClient.ws.status !== 0)
                return {
                    healthy: false,
                    message: 'Discord client is not connected',
                };
            if (!this.discordClient.isReady()) return { healthy: false };
            await this.discordClient.application.fetch();
            return { healthy: true };
        } catch {
            return {
                healthy: false,
                message: 'Discord health check failed',
            };
        }
    }

    private async checkFluxerHealth(): Promise<HealthStatus> {
        if (!this.fluxerClient)
            return { healthy: false, message: 'Fluxer client not initialized' };
        if (isFluxerApiBlocked())
            return {
                healthy: false,
                message: 'Fluxer API blocked this IP — backing off',
            };
        try {
            await this.fluxerClient.fetchApplication();
            markFluxerApiOk();
            const isReady = this.fluxerConnected();
            if (!isReady) {
                return {
                    healthy: false,
                    message: 'Fluxer client is not ready',
                };
            }
            return { healthy: true };
        } catch (err) {
            if (isFluxerApiBlockError(err)) {
                const cooldownMin = Math.round(markFluxerApiBlocked() / 60_000);
                this.logger.warn(
                    `Fluxer API blocked this IP — pausing Fluxer API calls for ~${cooldownMin} min`
                );
            }
            return {
                healthy: false,
                message: 'Fluxer health check failed',
            };
        }
    }

    private async pushHealthStatus(
        pushUrl: string,
        status: HealthStatus,
        ping?: number
    ): Promise<void> {
        try {
            const url = new URL(pushUrl);
            url.searchParams.set('status', status.healthy ? 'up' : 'down');
            if (status.message) url.searchParams.set('msg', status.message);
            if (ping !== undefined) url.searchParams.set('ping', String(ping));
            const res = await this.request(url, {
                signal: AbortSignal.timeout(5000),
                redirect: 'error',
            });
            if (!res.ok) {
                await res.body?.cancel();
                this.logger.error(`Health push failed with HTTP ${res.status}`);
                return;
            }
            const result = await responseJson(res, 16384).finally(() =>
                res.body?.cancel()
            );
            if (
                !result ||
                typeof result !== 'object' ||
                !('ok' in result) ||
                result.ok !== true
            )
                this.logger.warn('Health monitor did not acknowledge the push');
        } catch {
            this.logger.error('Health monitor request or response failed');
        }
    }

    private updateFluxerPresence(healthy: boolean): void {
        if (!this.fluxerClient?.user) return;
        // @fluxerjs/core types don't expose setPresence — cast to access the runtime method
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const user = this.fluxerClient.user as any;
        if (healthy) {
            user.setPresence?.({
                status: 'online',
                custom_status: { text: 'Bridging to Discord' },
            });
        } else {
            user.setPresence?.({
                status: 'dnd',
                custom_status: {
                    text: 'Discord unreachable — messages queued',
                },
            });
        }
    }

    private updateDiscordPresence(healthy: boolean): void {
        if (!this.discordClient?.user) return;
        if (healthy) {
            this.discordClient.user.setStatus('online');
            this.discordClient.user.setActivity('Bridging to Fluxer', {
                type: ActivityType.Watching,
            });
        } else {
            this.discordClient.user.setStatus('dnd');
            this.discordClient.user.setActivity(
                'Fluxer unreachable — messages queued',
                { type: ActivityType.Watching }
            );
        }
    }

    public async pushDiscordHealthStatus(): Promise<void> {
        if (!this.discordPushUrl || this.checkingDiscord) return;
        this.checkingDiscord = true;
        try {
            await this.checkDiscord(this.discordPushUrl);
        } catch {
            this.logger.error('Discord health update failed');
        } finally {
            this.checkingDiscord = false;
        }
    }

    private async checkDiscord(url: string) {
        const start = Date.now();
        const healthStatus = await this.checkDiscordHealth();
        const ping = Date.now() - start;

        if (healthStatus.healthy) {
            this.logger.info(`Discord health status: UP`);
        } else {
            this.logger.warn(
                `Discord health status: DOWN${healthStatus.message ? ` - ${healthStatus.message}` : ''}`
            );
        }
        const previous = this.lastDiscordHealthy;
        this.lastDiscordHealthy = healthStatus.healthy;
        this.discordAt = start;
        this.metricsService?.healthPingMs.set({ bot: 'discord' }, ping);
        await this.pushHealthStatus(url, healthStatus, ping);

        // Trigger queue drain on recovery
        if (healthStatus.healthy && previous === false) {
            this.logger.info('Discord recovered — triggering queue drain');
            this.onDiscordRecovered?.();
        }
        this.updateFluxerPresence(healthStatus.healthy);
    }

    public async pushFluxerHealthStatus(): Promise<void> {
        if (!this.fluxerPushUrl || this.checkingFluxer) return;
        this.checkingFluxer = true;
        try {
            await this.checkFluxer(this.fluxerPushUrl);
        } catch {
            this.logger.error('Fluxer health update failed');
        } finally {
            this.checkingFluxer = false;
        }
    }

    private async checkFluxer(url: string) {
        const client = this.fluxerClient;
        const start = Date.now();
        const healthStatus = await this.checkFluxerHealth();
        if (this.fluxerClient !== client) return;
        const ping = Date.now() - start;

        if (healthStatus.healthy) {
            this.fluxerConsecutiveDowns = 0;
            this.logger.info(`Fluxer health status: UP`);
        } else {
            this.fluxerConsecutiveDowns++;
            this.logger.warn(
                `Fluxer health status: DOWN${healthStatus.message ? ` - ${healthStatus.message}` : ''} (consecutive: ${this.fluxerConsecutiveDowns})`
            );
            if (!isFluxerApiBlocked()) {
                this.onFluxerDown?.(this.fluxerConsecutiveDowns);
            }
        }
        const previous = this.lastFluxerHealthy;
        this.lastFluxerHealthy = healthStatus.healthy;
        this.fluxerAt = start;
        this.metricsService?.healthPingMs.set({ bot: 'fluxer' }, ping);
        await this.pushHealthStatus(url, healthStatus, ping);
        if (this.fluxerClient !== client) return;

        // Trigger queue drain on recovery
        if (healthStatus.healthy && previous === false) {
            this.logger.info('Fluxer recovered — triggering queue drain');
            this.onFluxerRecovered?.();
        }
        this.updateDiscordPresence(healthStatus.healthy);
    }
}
