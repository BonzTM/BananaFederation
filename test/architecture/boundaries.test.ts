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
const coreExceptions = new Set([
    // The migrator needs the logger type until isolation joins the core module host.
    'src/core/db/moduleMigrator.ts -> src/addons/isolation',
]);

// Each value identifies the migration that removes the import.
const moduleExceptions = new Map([
    ['src/modules/threads/threadCatchUp.ts -> src/addons/host', 7],
    ['src/modules/threads/threadCatchUp.ts -> src/services/relayAttempt', 4],
    ['src/modules/threads/threadCatchUp.ts -> src/addons/isolation', 7],
    [
        'src/modules/threads/threadCatchUp.ts -> src/relay-extras/catchUp/select',
        4,
    ],
    ['src/modules/threads/threadCatchUpStart.ts -> src/addons/isolation', 7],
    ['src/modules/threads/threadEvents.ts -> src/relay-extras/edits', 4],
    ['src/modules/threads/threadMirror.ts -> src/addons/isolation', 7],
    ['src/modules/threads/threadMirror.ts -> src/guild-sync/links', 4],
    ['src/modules/threads/threadRecovery.ts -> src/services/relayAttempt', 4],
    ['src/modules/threads/threadRecovery.ts -> src/addons/isolation', 7],
    ['src/modules/threads/threadRelay.ts -> src/addons/isolation', 7],
    ['src/modules/threads/threadRelay.ts -> src/guild-sync/links', 4],
    ['src/modules/threads/threadWebhook.ts -> src/guild-sync/links', 4],
]);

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

function enforce({ from, to, typeOnly, local }: Edge) {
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
    if (from.startsWith('src/core/') && local && !to.startsWith('src/core/'))
        assert.ok(typeOnly && coreExceptions.has(label), label);
    if (to.startsWith('src/history-rewrite'))
        assert.ok(from.startsWith('src/history-rewrite/'), label);
    if (to.startsWith('src/fluxer-db/')) {
        assert.ok(
            /^src\/(fluxer-db|name-sync|history-rewrite)\//.test(from),
            label
        );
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
    web: ['links', 'relay'],
};

function checkModule(from: string, target: string, to: string) {
    const label = from + ' -> ' + to;
    if (
        from.startsWith('src/guild-sync/') &&
        target.startsWith('src/modules/threads/')
    )
        assert.equal(target, 'src/modules/threads/index.ts', label);
    if (moduleExceptions.has(label)) return;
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
            /^src\/modules\/(links|relay|threads|guild-sync|history|identity|fluxer-db)\/index\.ts$/.test(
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
    edges.forEach(enforce);
    const labels = new Set(edges.map((e) => e.from + ' -> ' + e.to));
    for (const label of [...coreExceptions, ...moduleExceptions.keys()])
        assert.ok(labels.has(label), 'Stale exception: ' + label);
    checkReachability(valueGraph(files, edges));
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
