import assert from 'node:assert/strict';
import {
    mkdtemp,
    mkdir,
    rm,
    symlink,
    writeFile,
    readFile,
    truncate,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import {
    DiskFileStore,
    MAX_FILE_BYTES,
} from '../../../src/modules/archive/files';
import {
    auditPrefix,
    verifyArchive,
} from '../../../src/modules/archive/verify';
import { AUDIT_BATCH } from '../../../src/modules/archive/auditStore';

async function fixture(t: TestContext) {
    const root = await mkdtemp(join(tmpdir(), 'bf-audit-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const disk = new DiskFileStore(root, async (body) => new Response(body));
    await disk.init();
    const sizes = new Map<string, { min: number; max: number }>();
    const batches: number[] = [];
    const catalog = {
        counts: async (prefix: string) => ({
            messages: 1,
            stored: sizes.size,
            blobs: [...sizes.keys()].filter((k) => k.startsWith(prefix)).length,
            pending: 0,
            failed: 0,
            gone: 0,
            invalidFiles: 0,
            staleAttachments: 0,
            invalidMessages: 0,
            privacyConflicts: 0,
            missingReferences: 0,
            attachmentSizeConflicts: 0,
        }),
        sizes: async (keys: readonly string[]) => {
            batches.push(keys.length);
            return new Map([...sizes].filter(([hash]) => keys.includes(hash)));
        },
    };
    const add = async (body: string) => {
        const { sha256, size } = await disk.put(body);
        sizes.set(sha256, { min: size, max: size });
        return {
            hash: sha256,
            path: join(root, 'files', sha256.slice(0, 2), sha256),
        };
    };
    return { root, disk, add, sizes, catalog, batches };
}

it('verifies empty and multi-block blobs and distinguishes corruption, size conflicts and loss', async (t) => {
    const { root, catalog, add, disk, sizes } = await fixture(t);
    const empty = await add('');
    const changed = await add('abc');
    const conflict = await add('test');
    await add('z'.repeat(300000));
    const initial = await verifyArchive(root, catalog);
    assert.equal(initial.ok, true);
    assert.equal(initial.files.verified, 4);
    await rm(empty.path);
    await writeFile(changed.path, 'bad');
    sizes.set(conflict.hash, { min: 4, max: 6 });
    await disk.put('unreferenced');
    const result = await verifyArchive(root, catalog);
    assert.equal(result.ok, false);
    assert.deepEqual(result.files, {
        blobs: 4,
        missing: 1,
        verified: 1,
        corrupt: 1,
        sizeMismatch: 1,
        unsafe: 0,
        orphans: 1,
        unexpected: 0,
    });
    assert.equal(await readFile(changed.path, 'utf8'), 'bad');
    assert.equal(
        (await verifyArchive(root, catalog, empty.hash.slice(0, 2))).files
            .missing,
        1
    );
});

it('does not traverse symlinks, misplaced files or an oversized sparse file', async (t) => {
    const { root, catalog, add } = await fixture(t);
    const link = await add('linked');
    const huge = await add('too large');
    await truncate(huge.path, MAX_FILE_BYTES + 1);
    const outside = join(root, 'private');
    await writeFile(outside, 'linked');
    await rm(link.path);
    await symlink(outside, link.path);
    await symlink(root, join(root, 'files', 'ff'));
    await writeFile(join(root, 'files', 'private filename'), 'test');
    const report = await verifyArchive(root, catalog);
    assert.equal(report.files.unexpected, 3);
    assert.equal(report.files.missing, 1);
    assert.equal(report.files.unsafe, 1);
    assert.doesNotMatch(JSON.stringify(report), /private|linked/);
});

it('bounds lookups, supports cancellation and rejects invalid scopes', async (t) => {
    const { root, catalog, batches } = await fixture(t);
    const folder = join(root, 'files', '00');
    await mkdir(folder);
    for (let n = 0; n <= AUDIT_BATCH; n++)
        await writeFile(join(folder, n.toString(16).padStart(64, '0')), '');
    assert.equal(
        (await verifyArchive(root, catalog, '00')).files.orphans,
        AUDIT_BATCH + 1
    );
    assert.deepEqual(batches, [AUDIT_BATCH, 1]);
    assert.throws(() => auditPrefix(['--apply']));
    assert.throws(() => auditPrefix(['--prefix', '..']));
    assert.equal(auditPrefix(['--prefix', '0a']), '0a');
    await assert.rejects(verifyArchive(root, catalog, '', AbortSignal.abort()));
    await assert.rejects(verifyArchive('relative', catalog));
    await assert.rejects(verifyArchive(join(root, 'absent'), catalog));
});

it('serializes removal behind placement and rechecks the digest after commit', async (t) => {
    const { root } = await fixture(t);
    let referenced = false;
    const disk = new DiskFileStore(
        root,
        async () => new Response('shared'),
        async () => referenced
    );
    let deletion: Promise<void> | undefined;
    const { sha256 } = await disk.put('file', async (blob) => {
        deletion = disk.remove(blob.sha256);
        await new Promise((resolve) => setImmediate(resolve));
        referenced = true;
        return true;
    });
    await deletion;
    const path = join(root, 'files', sha256.slice(0, 2), sha256);
    assert.equal(await readFile(path, 'utf8'), 'shared');
    referenced = false;
    await disk.put('file', async () => false);
    await assert.rejects(readFile(path), { code: 'ENOENT' });
});
