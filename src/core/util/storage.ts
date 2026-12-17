import { accessSync, constants, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export class StorageError extends Error {
    readonly code: string;

    constructor(
        path: string,
        readonly cause: unknown
    ) {
        const code =
            cause instanceof Error &&
            'code' in cause &&
            typeof cause.code === 'string'
                ? cause.code
                : 'UNKNOWN';
        const fix =
            code === 'EACCES' || code === 'EPERM'
                ? 'Check the mount and run chown -R 1000:1000 on the corresponding volume.'
                : 'The directory must be writable.';
        super(`Cannot write to ${path} (${code}). ${fix}`);
        this.code = code;
    }
}

export function requireWritableDirectory(dir: string) {
    try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        accessSync(dir, constants.W_OK | constants.X_OK);
    } catch (cause) {
        throw new StorageError(dir, cause);
    }
}

export function checkConfigStorage(dir: string) {
    requireWritableDirectory(dir);
    const logs = join(dir, 'logs');
    requireWritableDirectory(logs);
    for (const name of ['error.log', 'combined.log']) {
        const file = join(logs, name);
        if (!existsSync(file)) continue;
        try {
            accessSync(file, constants.W_OK);
        } catch (cause) {
            throw new StorageError(file, cause);
        }
    }
}
