// Scan current source and shipped text after both builds. Never print file contents.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { globSync, lstatSync, readFileSync } from 'node:fs';

function oldName(text) {
    return /bifr[o]e?st/i.test(text.normalize('NFKD').replace(/\p{M}/gu, ''));
}

function checkFile(path) {
    assert.ok(!oldName(path), 'Unexpected product name in path');
    const file = lstatSync(path);
    if (file.isDirectory()) return;
    assert.ok(file.isFile() && file.size <= 8388608, path);
    if (path === 'PROVENANCE.md') return;
    let value = readFileSync(path, 'utf8');
    if (path === 'test/identity/roleSync.test.ts') {
        // The regression test verifies a historical ban stays in place.
        value = value.replace(
            /'Banned on Discord \(Bifr[oö]st linked account\)'/u,
            ''
        );
    }
    assert.ok(!oldName(value), 'Unexpected product name in ' + path);
}

const tracked = execFileSync('git', ['ls-files', '-z'], {
    encoding: 'utf8',
    timeout: 10000,
    maxBuffer: 1024 * 1024,
})
    .split('\0')
    .filter(Boolean);
const built = globSync(['dist/**/*', 'dashboard/dist/**/*']);
assert.ok(tracked.includes('package.json') && tracked.includes('LICENSE'));
assert.ok(
    built.includes('dist/index.js') &&
        built.includes('dashboard/dist/index.html')
);
assert.ok(oldName('BiFrO\u0308St') && !oldName('BananaFederation'));
const paths = [...tracked, ...built];
assert.ok(paths.length < 10000);
paths.forEach(checkFile);
console.log(
    `Checked ${tracked.length} tracked paths and ${built.length} build paths`
);
