import type { ModulesConfig } from '../config/modules';
import type { ModuleLogger, IsolationBoundary } from './isolation';
import type { ModeController } from './mode';

/** What every add-on receives at start. */
export interface ModuleContext {
    readonly mode: ModeController;
    readonly boundary: IsolationBoundary;
    readonly logger: ModuleLogger;
    /** True when the environment allows apply mode at all. */
    readonly allowApply: boolean;
}

/** One add-on module. */
export interface FeatureModule {
    readonly name: string;
    start(context: ModuleContext): Promise<void>;
    stop(): Promise<void>;
}

export interface ModuleRegistration {
    readonly key: string;
    readonly enabled: (config: ModulesConfig) => boolean;
    readonly create?: () => FeatureModule;
}

// Leave headroom above the registry so adding a module needs no core changes.
export const MAX_MODULES = 16;

function checkModuleCount(count: number): void {
    if (count > MAX_MODULES) {
        throw new Error(
            `At most ${MAX_MODULES} add-ons are supported, got ${count}`
        );
    }
}

/**
 * One deadline for stopping every add-on together. Docker sends SIGKILL
 * 10 s after SIGTERM, so the add-ons get 8 s and the process has the rest
 * to exit on its own.
 */
export const DEFAULT_STOP_TIMEOUT_MS = 8_000;

/**
 * Picks the add-ons to run from the config. An add-on that is switched on
 * but has no implementation yet is reported in `missing`.
 */
export function createEnabledModules(
    config: ModulesConfig,
    registrations: readonly ModuleRegistration[]
): { addons: FeatureModule[]; missing: string[] } {
    checkModuleCount(registrations.length);
    const addons: FeatureModule[] = [];
    const missing: string[] = [];
    for (const { key, enabled, create } of registrations.slice()) {
        if (!enabled(config)) continue;
        if (create) addons.push(create());
        else missing.push(key);
    }
    return { addons, missing };
}

export class ModuleTimeoutError extends Error {
    constructor(label: string, timeoutMs: number) {
        super(`${label} timed out after ${timeoutMs}ms`);
        this.name = 'AddonTimeoutError';
    }
}

/** Rejects with {@link ModuleTimeoutError} when `promise` takes too long. */
export function withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    label: string
): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
            () => reject(new ModuleTimeoutError(label, timeoutMs)),
            timeoutMs
        );
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Starts and stops add-ons, each inside the isolation boundary. */
export class ModuleHost {
    private readonly started: FeatureModule[] = [];

    constructor(
        private readonly addons: readonly FeatureModule[],
        private readonly context: ModuleContext,
        private readonly stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS
    ) {
        checkModuleCount(addons.length);
        this.addons = addons.slice();
        const names = new Set(this.addons.map((addon) => addon.name));
        if (names.size !== addons.length) {
            throw new Error('Add-on names must be unique');
        }
        if (stopTimeoutMs <= 0) {
            throw new Error('stopTimeoutMs must be positive');
        }
    }

    /** Starts each add-on. A failed start never stops the others. */
    async startAll(): Promise<{ started: string[]; failed: string[] }> {
        const failed: string[] = [];
        for (const addon of this.addons) {
            const result = await this.context.boundary.run(
                addon.name,
                'start',
                () => addon.start(this.context)
            );
            if (result.ok) this.started.push(addon);
            else failed.push(addon.name);
        }
        return { started: this.started.map((addon) => addon.name), failed };
    }

    /**
     * Stops started add-ons in reverse order, all within one shared
     * deadline of `stopTimeoutMs`. An add-on still stopping at the deadline
     * is left behind; the ones after it are asked to stop but not waited
     * for.
     */
    async stopAll(now: () => number = Date.now): Promise<void> {
        const toStop = this.started.splice(0).reverse();
        const deadline = now() + this.stopTimeoutMs;
        for (const addon of toStop) {
            const left = deadline - now();
            if (left <= 0) {
                this.context.logger.warn(
                    `[addons] Shutdown deadline passed; not waiting for ${addon.name}`
                );
                // Still asked to stop, so its timers and listeners go.
                void this.context.boundary.run(addon.name, 'stop', () =>
                    addon.stop()
                );
                continue;
            }
            await this.context.boundary.run(addon.name, 'stop', () =>
                withTimeout(addon.stop(), left, addon.name)
            );
        }
    }
}
