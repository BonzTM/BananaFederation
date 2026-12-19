import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';

// Fluxer names a release by build date and time, for example 2026.1219.53529.
const RELEASE = /^\d{4}\.\d{1,4}\.\d{1,6}$/;

function parts(release: string): number[] {
    assert.match(release, RELEASE, `Invalid Fluxer release ${release}`);
    return release.split('.').map(Number);
}

function isNewer(release: string, than: string): boolean {
    const a = parts(release);
    const b = parts(than);
    const at = a.findIndex((value, index) => value !== b[index]);
    return at !== -1 && a[at] > b[at];
}

// The list is ascending, so its last entry is the newest verified release.
function verifiedReleases(json: string): string[] {
    const releases: unknown = JSON.parse(json)?.fluxer?.verified;
    assert.ok(Array.isArray(releases), 'fluxer.verified must be a list');
    assert.ok(releases.length > 0, 'fluxer.verified must not be empty');
    return releases.map((release, index) => {
        assert.equal(typeof release, 'string', 'A release must be a string');
        assert.match(release, RELEASE, `Invalid Fluxer release ${release}`);
        assert.ok(
            index === 0 || isNewer(release, releases[index - 1]),
            `${release} must be newer than ${releases[index - 1]}`
        );
        return String(release);
    });
}

// First column of the table under "## Verified releases".
function matrixReleases(markdown: string): string[] {
    const section = markdown
        .split(/^## /m)
        .find((text) => text.startsWith('Verified releases\n'));
    assert.ok(section, 'Missing the Verified releases section');
    const rows = section.split('\n').filter((line) => line.startsWith('| `'));
    return rows.map((row) => row.split('`')[1]);
}

function recorded(): string[] {
    return verifiedReleases(
        readFileSync('deploy/fluxer-compatibility.json', 'utf8')
    );
}

it('lists the verified Fluxer releases in the compatibility matrix', () => {
    const page = readFileSync('docs/compatibility.md', 'utf8');
    assert.deepEqual(matrixReleases(page), recorded());
});

it('names the newest verified Fluxer release in the README', () => {
    const readme = readFileSync('README.md', 'utf8');
    const found = /newest verified Fluxer release is `([^`]+)`/.exec(readme);
    const releases = recorded();
    assert.equal(found?.[1], releases[releases.length - 1]);
});

it('orders Fluxer releases by number, not by text', () => {
    assert.ok(isNewer('2026.1218.161330', '2026.1218.34340'));
    assert.ok(!isNewer('2026.1218.34340', '2026.1218.161330'));
    const list = (verified: string[]) =>
        JSON.stringify({ fluxer: { verified } });
    assert.throws(
        () => verifiedReleases(list(['2026.1219.53529', '2026.1218.161330'])),
        /must be newer/
    );
    assert.throws(() => verifiedReleases(list(['v1.0.0'])), /Invalid Fluxer/);
});
