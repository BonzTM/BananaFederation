import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { memoryStorage, Umzug } from 'umzug';
import { baseMigrations } from '../../../src/core/db/baseMigrations';

it('records one .js ledger name in source and compiled runs', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'bf-base-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const stem = '00001-baseline';
    writeFileSync(join(dir, stem + '.d.ts'), '');
    for (const ext of ['.ts', '.js']) {
        writeFileSync(join(dir, stem + ext), 'exports.up = async () => {};');
    }
    for (const ext of ['.ts', '.js']) {
        const storage = memoryStorage();
        const runner = new Umzug({
            migrations: baseMigrations(dir, ext),
            storage,
            logger: undefined,
        });
        const applied = await runner.up();
        assert.deepEqual(
            applied.map((m) => m.path),
            [join(dir, stem + ext)]
        );
        assert.deepEqual(await storage.executed({ context: {} }), [
            stem + '.js',
        ]);
        assert.deepEqual(await runner.pending(), []);
    }
});
