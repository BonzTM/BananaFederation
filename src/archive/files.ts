import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, statfs } from 'node:fs/promises';
import { checkDirectory } from './paths';
import { dirname, join } from 'node:path';
import { Readable, Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { FileGoneError } from '../services/fluxerFiles';
import { KeyedQueue } from '../relay-extras/queue';
import type { ArchiveFileStore, CommitBlob } from './types';

/** Time allowed for one download; Discord files go up to 500 MiB. */
export const FILE_TIMEOUT_MS = 10 * 60_000;
/** Refuses anything larger, well above Discord's own 500 MiB limit. */
export const MAX_FILE_BYTES = 1024 * 1024 * 1024;
/** Statuses for a file Discord no longer serves (fluxerFiles.ts). */
const GONE_STATUSES: ReadonlySet<number> = new Set([403, 404, 410]);
export const SHA256 = /^[0-9a-f]{64}$/;

export type Fetch = (
    url: string,
    init: { signal: AbortSignal }
) => Promise<Response>;

export class FileTooLargeError extends Error {
    constructor(readonly url: string) {
        super(`File is over ${MAX_FILE_BYTES} bytes`);
        this.name = 'FileTooLargeError';
    }
}

/** Hashes and counts bytes as they pass, refusing more than the cap. */
class Digest extends Transform {
    readonly hash = createHash('sha256');
    size = 0;

    constructor(private readonly url: string) {
        super();
    }

    override _transform(
        chunk: Buffer,
        _encoding: BufferEncoding,
        done: TransformCallback
    ): void {
        this.size += chunk.length;
        if (this.size > MAX_FILE_BYTES) {
            done(new FileTooLargeError(this.url));
            return;
        }
        this.hash.update(chunk);
        done(null, chunk);
    }
}

/**
 * Stores files on a local volume by SHA-256: `files/ab/<sha256>`. A
 * download goes to `tmp/` first and is renamed into place once complete,
 * so a crash never leaves a partial file under its hash.
 */
export class DiskFileStore implements ArchiveFileStore {
    private readonly mutations = new KeyedQueue();

    constructor(
        private readonly root: string,
        private readonly fetcher: Fetch = fetch,
        private readonly referenced?: (hash: string) => Promise<boolean>
    ) {}

    /** Makes the store's folders. Call once before use. */
    async init(): Promise<void> {
        await mkdir(this.root, { recursive: true, mode: 0o700 });
        await checkDirectory(this.root);
        for (const name of ['tmp', 'files']) {
            const path = join(this.root, name);
            await mkdir(path, { recursive: true, mode: 0o700 });
            await checkDirectory(path);
        }
    }

    async put(
        url: string,
        commit?: CommitBlob
    ): Promise<{ sha256: string; size: number }> {
        await checkDirectory(join(this.root, 'tmp'));
        const res = await this.fetcher(url, {
            signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
        });
        if (!res.ok || !res.body) {
            await res.body?.cancel();
            if (GONE_STATUSES.has(res.status))
                throw new FileGoneError(url, res.status);
            throw new Error(`File download failed with HTTP ${res.status}`);
        }
        const temp = join(this.root, 'tmp', randomUUID());
        try {
            const digest = new Digest(url);
            const body = Readable.fromWeb(res.body as WebReadableStream);
            await pipeline(
                body,
                digest,
                createWriteStream(temp, { flags: 'wx', mode: 0o600 })
            );
            const sha256 = digest.hash.digest('hex');
            const stored = { sha256, size: digest.size };
            // Serialize only placement and metadata commit, never the download.
            await this.mutations.run(sha256, async () => {
                await this.place(temp, sha256);
                if (commit && !(await commit(stored)))
                    await this.removeUnused(sha256);
            });
            return stored;
        } finally {
            await rm(temp, { force: true });
        }
    }

    async remove(sha256: string): Promise<void> {
        if (!SHA256.test(sha256)) throw new Error('not a SHA-256');
        await this.mutations.run(sha256, () => this.removeUnused(sha256));
    }

    private async removeUnused(sha256: string) {
        if (await this.referenced?.(sha256)) return;
        const target = this.pathOf(sha256);
        try {
            await checkDirectory(dirname(target));
            await rm(target, { force: true });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
    }

    async freeBytes(): Promise<number> {
        const fs = await statfs(this.root);
        return fs.bavail * fs.bsize;
    }

    /** Atomically replace stale or damaged bytes with the verified download. */
    private async place(temp: string, sha256: string): Promise<void> {
        const target = this.pathOf(sha256);
        await checkDirectory(join(this.root, 'files'));
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await checkDirectory(dirname(target));
        await rename(temp, target);
    }

    private pathOf(sha256: string): string {
        return join(this.root, 'files', sha256.slice(0, 2), sha256);
    }
}
