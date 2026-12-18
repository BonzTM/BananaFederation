import type { Client as FluxerClient } from '@fluxerjs/core';
import type HealthCheckService from '../health/HealthCheckService';
import logger from '../logger/logger';
const FLUXER_DOWN_THRESHOLD = 5; // 5 × 30s = 2.5 min before restart
const FLUXER_MAX_RESTARTS = 3; // restart up to N times, then long backoff
const FLUXER_BACKOFF_MS = 20 * 60_000; // 20 min wait after exhausting restarts

export class FluxerSupervisor {
    readonly fluxerClientRef: { current: FluxerClient | null } = {
        current: null,
    };
    private fluxerRestartAttempts = 0;
    private fluxerRestartState: 'idle' | 'restarting' | 'backoff' = 'idle';

    private retry?: ReturnType<typeof globalThis.setTimeout>;
    constructor(
        private readonly healthCheckService: HealthCheckService,
        private readonly startFluxerClient: () => Promise<FluxerClient>,
        private readonly destroy: (
            client: FluxerClient | null
        ) => Promise<void> | undefined,
        private readonly setTimeout: typeof globalThis.setTimeout,
        private readonly stopping: () => boolean
    ) {}

    private async login() {
        try {
            this.fluxerClientRef.current = await this.startFluxerClient();
            this.healthCheckService.resetFluxerDownCount();
        } catch (err) {
            // The SDK clears its REST token when gateway login fails.
            this.healthCheckService.setFluxerClient(null);
            throw err;
        }
    }

    private async doFluxerRestart() {
        if (this.stopping()) return;
        this.fluxerRestartState = 'restarting';
        this.fluxerRestartAttempts++;
        logger.warn(
            `[Fluxer] Restarting client (attempt #${this.fluxerRestartAttempts})...`
        );
        this.healthCheckService.resetFluxerDownCount();
        try {
            await this.destroy(this.fluxerClientRef.current);
            this.fluxerClientRef.current = null;
            this.healthCheckService.setFluxerClient(null);
        } catch {
            logger.error(
                '[Fluxer] Cannot confirm shutdown. Deferring restart.'
            );
            this.enterFluxerBackoff();
            return;
        }
        await new Promise((r) => this.setTimeout(r, 3_000));
        if (this.stopping()) return;
        try {
            await this.login();
            logger.info(
                `[Fluxer] Client restarted successfully (attempt #${this.fluxerRestartAttempts})`
            );
            this.fluxerRestartState = 'idle';
        } catch (err) {
            logger.error(
                `[Fluxer] Restart #${this.fluxerRestartAttempts} failed:`,
                err
            );
            this.enterFluxerBackoff();
        }
    }

    private enterFluxerBackoff() {
        this.fluxerRestartState = 'backoff';
        this.healthCheckService.resetFluxerDownCount();
        logger.warn(
            `[Fluxer] Entering ${FLUXER_BACKOFF_MS / 60_000}-minute backoff before next restart`
        );
        const retry = this.setTimeout(() => {
            this.retryAfterBackoff(retry).catch((err) =>
                logger.error('[Fluxer] Restart after backoff failed:', err)
            );
        }, FLUXER_BACKOFF_MS);
        this.retry = retry;
    }

    private async retryAfterBackoff(
        retry: ReturnType<typeof globalThis.setTimeout>
    ) {
        if (this.stopping() || this.retry !== retry) return;
        const healthy =
            this.fluxerClientRef.current &&
            (await this.healthCheckService.fluxerHealthyNow());
        if (this.stopping() || this.retry !== retry) return;
        this.retry = undefined;
        this.fluxerRestartState = 'idle';
        if (healthy) {
            this.resetAttempts();
            return;
        }
        await this.doFluxerRestart();
    }

    resetAttempts() {
        if (this.retry) {
            // Only a live client can cancel a pending login.
            if (!this.fluxerClientRef.current) return;
            clearTimeout(this.retry);
            this.retry = undefined;
            this.fluxerRestartState = 'idle';
        }
        this.fluxerRestartAttempts = 0;
    }

    watch() {
        this.healthCheckService.setOnFluxerDown((count) => {
            if (this.stopping() || this.fluxerRestartState !== 'idle') return;
            if (count < FLUXER_DOWN_THRESHOLD) return;
            if (this.fluxerRestartAttempts >= FLUXER_MAX_RESTARTS) {
                this.enterFluxerBackoff();
                return;
            }
            this.doFluxerRestart().catch((err) =>
                logger.error('[Fluxer] Restart error:', err)
            );
        });
    }

    connectFluxer = async () => {
        try {
            await this.login();
        } catch (err) {
            logger.error('[Fluxer] Initial connection failed:', err);
            this.enterFluxerBackoff();
        }
    };
}
