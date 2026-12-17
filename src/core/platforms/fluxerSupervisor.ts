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

    constructor(
        private readonly healthCheckService: HealthCheckService,
        private readonly startFluxerClient: () => Promise<FluxerClient>,
        private readonly destroy: (
            client: FluxerClient | null
        ) => Promise<void> | undefined,
        private readonly setTimeout: typeof globalThis.setTimeout
    ) {}

    private async doFluxerRestart() {
        this.fluxerRestartState = 'restarting';
        this.fluxerRestartAttempts++;
        logger.warn(
            `[Fluxer] Restarting client (attempt #${this.fluxerRestartAttempts})...`
        );
        this.healthCheckService.resetFluxerDownCount();
        try {
            await this.destroy(this.fluxerClientRef.current);
            this.fluxerClientRef.current = null;
        } catch {
            logger.error(
                '[Fluxer] Cannot confirm shutdown. Deferring restart.'
            );
            this.enterFluxerBackoff();
            return;
        }
        await new Promise((r) => this.setTimeout(r, 3_000));
        try {
            this.fluxerClientRef.current = await this.startFluxerClient();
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
        this.setTimeout(() => {
            this.fluxerRestartState = 'idle';
            this.doFluxerRestart().catch((err) =>
                logger.error('[Fluxer] Restart after backoff failed:', err)
            );
        }, FLUXER_BACKOFF_MS);
    }

    resetAttempts() {
        this.fluxerRestartAttempts = 0;
    }

    watch() {
        this.healthCheckService.setOnFluxerDown((count) => {
            if (this.fluxerRestartState !== 'idle') return;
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
            this.fluxerClientRef.current = await this.startFluxerClient();
        } catch (err) {
            logger.error('[Fluxer] Initial connection failed:', err);
            this.enterFluxerBackoff();
        }
    };
}
