import type { ModuleDatabaseState } from '../db/moduleMigrator';

/**
 * The result of the add-on migrations at startup. The relay's src/main.ts
 * ignores the return value of initModuleDatabase, so the add-on hooks it
 * calls afterwards (intents, commands, startModules) read it here: after a
 * failed migration they leave the relay as it is.
 */
let current: ModuleDatabaseState | null = null;

export function recordModuleDatabaseState(state: ModuleDatabaseState): void {
    current = state;
}

/** Null before initModuleDatabase has run. */
export function moduleDatabaseState(): ModuleDatabaseState | null {
    return current;
}
