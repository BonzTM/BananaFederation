import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { checkArchiveStorage } from '../../../src/modules/archive/paths';
import {
    checkConfigStorage,
    StorageError,
} from '../../../src/core/util/storage';

it('reports blocked log and archive directories before starting writers', async (t) => {
    if (process.getuid?.() === 0) {
        assert.equal(
            process.getuid(),
            0,
            'Root bypasses directory mode checks'
        );
        return;
    }
    const dir = await mkdtemp(join(tmpdir(), 'storage-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await mkdir(join(dir, 'logs'), { mode: 0o500 });
    await mkdir(join(dir, 'tmp'), { mode: 0o500 });
    assert.throws(
        () => checkConfigStorage(dir),
        /logs.*EACCES.*chown -R 1000:1000/
    );
    await assert.rejects(
        checkArchiveStorage(dir),
        /tmp.*EACCES.*chown -R 1000:1000/
    );
});

it('preserves filesystem errors without recommending ownership changes for read-only mounts', () => {
    const cause = Object.assign(new Error(), { code: 'EROFS' });
    const error = new StorageError('/archive', cause);
    assert.equal(error.code, 'EROFS');
    assert.equal(error.cause, cause);
    assert.match(error.message, /archive.*EROFS.*must be writable/);
    assert.doesNotMatch(error.message, /chown/);
});
