// Scan current source and shipped text after both builds. Never print file contents.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { globSync, lstatSync, readFileSync, readlinkSync } from 'node:fs';

function oldName(text) {
    return /bifr[o]e?st/i.test(text.normalize('NFKD').replace(/\p{M}/gu, ''));
}

function checkFile(path) {
    const migration =
        /^(deploy\/migrate-from-bifr[o]st\.sql|docs\/migrating-from-bifr[o]st\.md)$/.test(
            path
        );
    assert.ok(migration || !oldName(path), 'Unexpected product name in path');
    const file = lstatSync(path);
    if (file.isDirectory()) return;
    // Claude Code reads skills through a link. The target is a tracked folder,
    // so its files are checked under their own path.
    const skill = /^\.claude\/skills\/([\w-]+)$/.exec(path)?.[1];
    if (skill && file.isSymbolicLink()) {
        const target = `../../.agents/skills/${skill}`;
        assert.equal(readlinkSync(path), target, path);
        return;
    }
    assert.ok(file.isFile() && file.size <= 8388608, path);
    if (migration || path === 'PROVENANCE.md') return;
    let value = readFileSync(path, 'utf8');
    // Allow attribution and links to the migration guide.
    if (path === 'README.md' || path === 'docs/installation.md') {
        value = value.replace(
            /Bifr[ö]st|migrating-from-bifr[o]st\.md|KartoffelChipss\/bifr[o]st/gu,
            ''
        );
    }
    if (['.dockerignore', 'Dockerfile', 'test/rehearsal/image.sh'].includes(path)) {
        value = value.replace(/deploy\/migrate-from-bifr[o]st\.sql\b/g, '');
    }
    if (path === 'test/integration/name-sync.test.ts') {
        value = value.replace(/\bbifr[o]st(?:_bridge)?\b/g, '');
    }
    if (
        [
            'src/modules/identity/moderation.ts',
            'dist/modules/identity/moderation.js',
            'test/modules/identity/roleSync.test.ts',
        ].includes(path)
    ) {
        value = value.replace(
            /Banned on Discord \(Bifr[ö]st linked account\)/u,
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
    built.includes('dist/main.js') &&
        built.includes('dashboard/dist/index.html')
);
assert.ok(oldName('BiFrO\u0308St') && !oldName('BananaFederation'));
const paths = [...tracked, ...built];
assert.ok(paths.length < 10000);
paths.forEach(checkFile);
console.log(
    `Checked ${tracked.length} tracked paths and ${built.length} build paths`
);
