import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve, relative } from 'node:path';
import { it } from 'node:test';
import ts from 'typescript';

interface Edge {
    from: string;
    to: string;
    typeOnly: boolean;
}
const base = process.cwd();
const roots = ['src', 'dashboard/src'];
const coreExceptions = new Map([
    ['src/core/db/moduleMigrator.ts -> src/addons/config', 2],
    ['src/core/db/moduleMigrator.ts -> src/addons/isolation', 7],
]);

function dependencies(from: string) {
    const source = readFileSync(from, 'utf8');
    const info = ts.preProcessFile(source, true, true);
    assert.ok(info.importedFiles.length < 500);
    return info.importedFiles.map(({ fileName, pos }) => {
        const target = fileName.startsWith('@/')
            ? resolve('dashboard/src', fileName.slice(2))
            : fileName.startsWith('.')
              ? resolve(dirname(from), fileName)
              : undefined;
        const to = target ? relative(base, target) : fileName;
        const typeOnly = /\bimport\s+type\s+[^;]*\bfrom\s*['"]?$/.test(
            source.slice(Math.max(0, pos - 2048), pos)
        );
        return { from, to, typeOnly };
    });
}

function scan() {
    const files = roots.flatMap((root) =>
        ts.sys.readDirectory(root, ['.ts', '.tsx'], undefined, undefined, 24)
    );
    assert.ok(files.length > 100 && files.length < 5000);
    const edges = files.flatMap(dependencies);
    assert.ok(
        edges.some(
            (e) =>
                e.from === 'src/name-sync/index.ts' &&
                e.to === 'src/fluxer-db/pool'
        )
    );
    assert.ok(
        edges.some(
            (e) =>
                e.from === 'dashboard/src/api/client.ts' &&
                e.to === 'src/web/types'
        )
    );
    return { edges, files };
}

function enforce({ from, to, typeOnly }: Edge) {
    const label = from + ' -> ' + to;
    if (from.startsWith('dashboard/')) {
        if (to.startsWith('src/'))
            assert.ok(to === 'src/web/types' && typeOnly, label);
        assert.ok(
            ![
                'pg',
                'sequelize',
                'sqlite3',
                'discord.js',
                '@fluxerjs/core',
            ].includes(to),
            label
        );
        return;
    }
    assert.ok(!to.startsWith('dashboard/'), label);
    if (
        from.startsWith('src/core/') &&
        to.startsWith('src/') &&
        !to.startsWith('src/core/')
    )
        assert.ok(typeOnly && coreExceptions.has(label), label);
    if (to.startsWith('src/history-rewrite'))
        assert.ok(from.startsWith('src/history-rewrite/'), label);
    if (to.startsWith('src/fluxer-db/')) {
        const config =
            from === 'src/addons/config.ts' &&
            to === 'src/fluxer-db/pool' &&
            typeOnly;
        assert.ok(
            config ||
                /^src\/(fluxer-db|name-sync|history-rewrite)\//.test(from),
            label
        );
    }
    if (to === 'pg' || to.startsWith('pg/')) assert.fail(label);
}

it('keeps direct Fluxer storage access, offline rewrites and the browser separated', (t) => {
    const { edges, files } = scan();
    edges.forEach(enforce);
    const pools = files
        .filter((f) => /new\s+Sequelize\s*\(/.test(readFileSync(f, 'utf8')))
        .sort();
    assert.deepEqual(pools, [
        'src/core/db/sequelize.ts',
        'src/db/review.ts',
        'src/fluxer-db/pool.ts',
        'src/history-rewrite/cli.ts',
    ]);
    const server = files.filter((f) => f.startsWith('src/')).length;
    t.diagnostic(
        `${server} server and ${files.length - server} dashboard files, ${edges.length} import references including types`
    );
});
