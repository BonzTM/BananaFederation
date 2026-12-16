import { lstat, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';

// Reject redirected mounts. The volume still requires a trusted, exclusive writer.
export async function checkDirectory(path: string) {
    if (
        !(await lstat(path)).isDirectory() ||
        (await realpath(path)) !== resolve(path)
    )
        throw new Error('Archive directory must be a real directory');
}
