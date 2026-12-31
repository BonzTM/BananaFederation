import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve, relative } from 'node:path';
import { it } from 'node:test';
import ts from 'typescript';

interface Edge {
    from: string;
    to: string;
    typeOnly: boolean;
    local: boolean;
}
const base = process.cwd();
const roots = ['src', 'dashboard/src'];
// Use emitted requires so inline type specifiers and type re-exports cannot form cycles.
function runtimeImports(from: string, source: string) {
    if (from.endsWith('.d.ts')) return new Set<string>();
    const { outputText } = ts.transpileModule(source, {
        fileName: from,
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2015,
        },
    });
    return new Set(
        ts
            .preProcessFile(outputText, true, true)
            .importedFiles.map((f) => f.fileName)
    );
}

function dependencies(from: string) {
    const source = readFileSync(from, 'utf8');
    const info = ts.preProcessFile(source, true, true);
    assert.ok(info.importedFiles.length < 500);
    const runtime = from.startsWith('src/')
        ? runtimeImports(from, source)
        : undefined;
    return info.importedFiles.map(({ fileName, pos }) => {
        const target = fileName.startsWith('@/')
            ? resolve('dashboard/src', fileName.slice(2))
            : fileName.startsWith('.')
              ? resolve(dirname(from), fileName)
              : undefined;
        const to = target ? relative(base, target) : fileName;
        const typeOnly = runtime
            ? !runtime.has(fileName)
            : /\bimport\s+type\s+[^;]*\bfrom\s*['"]?$/.test(
                  source.slice(Math.max(0, pos - 2048), pos)
              );
        return { from, to, typeOnly, local: !!target || to.startsWith('src/') };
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
                e.from === 'src/modules/name-sync/module.ts' &&
                e.to === 'src/modules/fluxer-db'
        )
    );
    assert.ok(
        edges.some(
            (e) =>
                e.from === 'dashboard/src/api/client.ts' &&
                e.to === 'src/modules/web/types'
        )
    );
    return { edges, files };
}

function enforce({ from, to, typeOnly, local }: Edge) {
    const label = from + ' -> ' + to;
    if (from.startsWith('dashboard/')) {
        if (to.startsWith('src/'))
            assert.ok(to === 'src/modules/web/types' && typeOnly, label);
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
    if (from.startsWith('src/core/') && local && !to.startsWith('src/core/'))
        assert.fail(label);
    const database = 'src/modules/fluxer-db';
    const internal = from.startsWith(database + '/');
    const tool = from.startsWith('src/tools/');
    if (to === database || to.startsWith(database + '/')) {
        assert.ok(
            internal ||
                tool ||
                from.startsWith('src/modules/name-sync/') ||
                from.startsWith('src/wiring/'),
            label
        );
        if (
            to === database + '/rewrite' ||
            to.startsWith(database + '/rewrite/')
        )
            assert.ok(internal || tool, label);
    }
    if (to === 'pg' || to.startsWith('pg/')) assert.fail(label);
}

const lowerModules: Record<string, string[]> = {
    links: [],
    relay: ['links'],
    threads: ['relay'],
    'guild-sync': ['threads', 'relay'],
    history: ['guild-sync', 'threads', 'relay'],
    identity: ['history', 'guild-sync', 'relay'],
    archive: ['guild-sync', 'relay'],
    'name-sync': ['guild-sync', 'relay', 'fluxer-db'],
    'fluxer-db': ['history'],
    'afk-mover': ['guild-sync'],
    web: ['links', 'relay'],
};

function checkModule(from: string, target: string, to: string) {
    const label = from + ' -> ' + to;
    const composition =
        from === 'src/main.ts' ||
        from.startsWith('src/wiring/') ||
        from.startsWith('src/tools/');
    if (!composition && target.startsWith('src/modules/')) {
        const root = 'src/modules/' + target.split('/')[2] + '/';
        if (!from.startsWith(root))
            assert.equal(target, root + 'index.ts', label);
    }
    if (!from.startsWith('src/modules/') || target.startsWith('src/core/'))
        return;
    const owner = from.split('/')[2];
    if (target.startsWith(`src/modules/${owner}/`)) return;
    const allowed = lowerModules[owner]?.some(
        (name) => target === `src/modules/${name}/index.ts`
    );
    assert.ok(allowed, from + ' -> ' + target);
}

function valueGraph(files: string[], edges: Edge[]) {
    const graph = new Map<string, Set<string>>();
    for (const file of files)
        if (file.startsWith('src/')) graph.set(file, new Set());
    for (const { from, to, local, typeOnly } of edges) {
        const imports = graph.get(from);
        if (!imports || !local) continue;
        const stem = to.replace(/\.js$/, '');
        const target = [
            stem + '.ts',
            stem + '/index.ts',
            stem,
            stem + '.d.ts',
        ].find((f) => graph.has(f));
        assert.ok(target, from + ' -> ' + to);
        checkModule(from, target, to);
        if (!typeOnly) imports.add(target);
    }
    return graph;
}

const environment = [
    'src/core/config/env.ts',
    'src/core/logger/logger.ts',
    'src/core/db/sequelize.ts',
];

function checkReachability(graph: Map<string, Set<string>>) {
    for (const [file, imports] of graph) {
        const reached = new Set(imports);
        // Each file enters the work list at most once.
        for (const next of reached) {
            assert.ok(reached.size <= graph.size);
            assert.notEqual(next, file, 'Runtime import cycle through ' + file);
            for (const target of graph.get(next) ?? []) reached.add(target);
        }
        if (
            /^src\/modules\/(links|relay|threads|guild-sync|history|identity|fluxer-db|archive|name-sync|afk-mover)\/index\.ts$/.test(
                file
            )
        ) {
            for (const target of environment)
                assert.ok(!reached.has(target), file + ' loads ' + target);
        }
    }
}

it('checks import boundaries, runtime cycles and database ownership', (t) => {
    const { edges, files } = scan();
    for (const file of files) {
        if (
            file.startsWith('src/') &&
            !file.startsWith('src/modules/fluxer-db/')
        )
            assert.doesNotMatch(
                readFileSync(file, 'utf8'),
                /fluxer_kv|__fluxer_type/i,
                file + ' must keep Fluxer storage details inside fluxer-db'
            );
    }
    edges.forEach(enforce);
    checkReachability(valueGraph(files, edges));
    const pools = files
        .filter((f) => /new\s+Sequelize\s*\(/.test(readFileSync(f, 'utf8')))
        .sort();
    assert.deepEqual(pools, [
        'src/core/db/sequelize.ts',
        'src/modules/fluxer-db/pool.ts',
        'src/tools/historyRewrite.ts',
        'src/tools/reviewDatabase.ts',
    ]);
    const server = files.filter((f) => f.startsWith('src/')).length;
    t.diagnostic(
        `${server} server and ${files.length - server} dashboard files, ${edges.length} import references including types`
    );
});
