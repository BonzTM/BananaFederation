import { checkDirectory } from './paths';
import { createHash } from 'node:crypto';
import { constants, type Dirent } from 'node:fs';
import { open, opendir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
    AUDIT_BATCH,
    type ArchiveAuditStore,
    type FileSizes,
} from './auditStore';
import { FILE_TIMEOUT_MS, MAX_FILE_BYTES, SHA256 } from './files';

const PREFIX = /^[0-9a-f]{2}$/;
const MAX_ENTRIES = 1_000_000;
const BLOCK = 128 * 1024;
type Catalog = Pick<ArchiveAuditStore, 'counts' | 'sizes'>;

export function auditPrefix(args: readonly string[]) {
    if (!args.length) return '';
    if (args.length !== 2 || args[0] !== '--prefix' || !PREFIX.test(args[1]))
        throw new Error('Expected a two-digit lowercase hex prefix');
    return args[1];
}

async function visit(
    path: string,
    signal: AbortSignal,
    inspect: (entry: Dirent) => Promise<void>
) {
    await checkDirectory(path);
    const dir = await opendir(path);
    try {
        for (let n = 0; n <= MAX_ENTRIES; n++) {
            signal.throwIfAborted();
            const entry = await dir.read();
            if (!entry) return;
            if (n === MAX_ENTRIES)
                throw new Error('Directory entry limit exceeded');
            await inspect(entry);
        }
    } finally {
        await dir.close();
    }
}

async function inspectFile(
    path: string,
    digest: string,
    sizes: FileSizes,
    signal: AbortSignal
) {
    const deadline = AbortSignal.any([
        signal,
        AbortSignal.timeout(FILE_TIMEOUT_MS),
    ]);
    const file = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
        const before = await file.stat();
        if (!before.isFile() || before.size > MAX_FILE_BYTES) return 'unsafe';
        const hash = createHash('sha256');
        const buffer = Buffer.allocUnsafe(BLOCK);
        let offset = 0;
        for (
            let n = 0;
            n < MAX_FILE_BYTES / BLOCK && offset < before.size;
            n++
        ) {
            deadline.throwIfAborted();
            const { bytesRead } = await file.read(
                buffer,
                0,
                Math.min(BLOCK, before.size - offset),
                offset
            );
            if (!bytesRead) break;
            offset += bytesRead;
            hash.update(buffer.subarray(0, bytesRead));
        }
        const after = await file.stat();
        deadline.throwIfAborted();
        if (
            offset !== before.size ||
            before.ctimeMs !== after.ctimeMs ||
            before.size !== after.size
        )
            throw new Error('Archive changed during inspection');
        if (hash.digest('hex') !== digest) return 'corrupt';
        if (offset !== sizes.min || offset !== sizes.max) return 'sizeMismatch';
        return 'verified';
    } finally {
        await file.close();
    }
}

function counters() {
    return {
        verified: 0,
        corrupt: 0,
        sizeMismatch: 0,
        unsafe: 0,
        orphans: 0,
        unexpected: 0,
        matched: 0,
    };
}

type Counts = ReturnType<typeof counters>;

async function inspectBatch(
    folder: string,
    hashes: string[],
    catalog: Catalog,
    counts: Counts,
    signal: AbortSignal
) {
    if (!hashes.length) return;
    const expected = await catalog.sizes(hashes);
    for (const hash of hashes) {
        signal.throwIfAborted();
        const sizes = expected.get(hash);
        if (!sizes) {
            counts.orphans++;
            continue;
        }
        counts.matched++;
        const outcome = await inspectFile(
            join(folder, hash),
            hash,
            sizes,
            signal
        );
        counts[outcome]++;
    }
    hashes.length = 0;
}

async function inspectShard(
    folder: string,
    prefix: string,
    catalog: Catalog,
    counts: Counts,
    signal: AbortSignal
) {
    const hashes: string[] = [];
    const flush = () => inspectBatch(folder, hashes, catalog, counts, signal);
    await visit(folder, signal, async (entry) => {
        if (
            !entry.isFile() ||
            !entry.name.startsWith(prefix) ||
            !SHA256.test(entry.name)
        ) {
            counts.unexpected++;
            return;
        }
        hashes.push(entry.name);
        if (hashes.length === AUDIT_BATCH) await flush();
    });
    await flush();
}

// Inspect a fenced, immutable restore. Only validated disk basenames become
// paths. A database hash never selects a file to open.
export async function verifyArchive(
    root: string,
    catalog: Catalog,
    prefix = '',
    signal = AbortSignal.timeout(24 * 60 * 60_000)
) {
    if (!isAbsolute(root) || (prefix !== '' && !PREFIX.test(prefix)))
        throw new Error('Invalid archive scope');
    signal.throwIfAborted();
    const folder = join(root, 'files');
    await checkDirectory(root);
    const metadata = await catalog.counts(prefix);
    const totals = counters();
    await visit(folder, signal, async (entry) => {
        if (prefix && entry.name !== prefix) return;
        if (!PREFIX.test(entry.name) || !entry.isDirectory()) {
            totals.unexpected++;
            return;
        }
        await inspectShard(
            join(folder, entry.name),
            entry.name,
            catalog,
            totals,
            signal
        );
    });
    signal.throwIfAborted();
    const { matched, ...files } = totals;
    const { blobs, stored, messages, ...issues } = metadata;
    const missing = blobs - matched;
    if (missing < 0) throw new Error('Archive changed during inspection');
    const ok =
        Object.values(issues).every((value) => value === 0) &&
        missing === 0 &&
        files.verified === blobs &&
        !files.unexpected &&
        !files.orphans;
    return {
        ok,
        prefix: prefix || null,
        messages,
        stored,
        issues,
        files: { ...files, blobs, missing },
    };
}
