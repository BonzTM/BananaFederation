import { requireWritableDirectory } from '../../core/util/storage';
import { lstat, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';

// Reject redirected mounts. The volume still requires a trusted, exclusive writer.
export async function checkDirectory(path: string) {
    if (
        !(await lstat(path)).isDirectory() ||
        (await realpath(path)) !== resolve(path)
    )
        throw new Error('Archive directory must be a real directory');
}

export async function checkArchiveStorage(root: string) {
    for (const dir of [root, join(root, 'tmp'), join(root, 'files')]) {
        requireWritableDirectory(dir);
        await checkDirectory(dir);
    }
}
