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

const moduleExceptions = new Set([
    // Platform clients register commands and relays until event registration moves to wiring.
    'src/discord.ts -> src/modules/links/commands/discord/AutolinkDiscordCommandHandler',
    'src/discord.ts -> src/modules/links/commands/discord/HelpDiscordCommandHandler',
    'src/discord.ts -> src/modules/links/commands/discord/LinkDiscordCommandHandler',
    'src/discord.ts -> src/modules/links/commands/discord/ListDiscordCommandHandler',
    'src/discord.ts -> src/modules/links/commands/discord/StatsDiscordCommandHandler',
    'src/discord.ts -> src/modules/links/commands/discord/UnlinkDiscordCommandHandler',
    'src/discord.ts -> src/modules/relay/messageRelay/DiscordToFluxerMessageRelay',
    'src/discord.ts -> src/modules/relay/messageTransformer/DiscordMessageTransformer',
    'src/fluxer.ts -> src/modules/links/commands/fluxer/AutolinkFluxerCommandHandler',
    'src/fluxer.ts -> src/modules/links/commands/fluxer/HelpFluxerCommandHandler',
    'src/fluxer.ts -> src/modules/links/commands/fluxer/LinkFluxerCommandHandler',
    'src/fluxer.ts -> src/modules/links/commands/fluxer/ListFluxerCommandHandler',
    'src/fluxer.ts -> src/modules/links/commands/fluxer/StatsFluxerCommandHandler',
    'src/fluxer.ts -> src/modules/links/commands/fluxer/UnlinkFluxerCommandHandler',
    'src/fluxer.ts -> src/modules/relay/messageRelay/FluxerToDiscordMessageRelay',
    'src/fluxer.ts -> src/modules/relay/messageTransformer/FluxerMessageTransformer',
    // Command registration needs the environment-dependent handler until it moves to wiring.
    'src/addons/commands.ts -> src/modules/guild-sync/commandHandler',
    // Read stores directly until wiring supplies callbacks. Both barrels load guild sync.
    'src/modules/guild-sync/module.ts -> src/modules/history/store',
    'src/modules/guild-sync/module.ts -> src/modules/identity/store',
    // Status reads only the totals type until guild sync owns it.
    'src/modules/guild-sync/status.ts -> src/modules/history/types',
    'src/modules/guild-sync/statusBoard.ts -> src/modules/history/types',
    // Startup constructs the concrete repositories and relay services until wiring owns them.
    'src/index.ts -> src/modules/links/db/sequelizerepos/SequelizeChannelLinkRepository',
    'src/index.ts -> src/modules/links/db/sequelizerepos/SequelizeGuildLinkRepository',
    'src/index.ts -> src/modules/links/db/sequelizerepos/SequelizeMessageLinkRepository',
    'src/index.ts -> src/modules/relay/MessageQueueService',
    'src/index.ts -> src/modules/relay/WebhookService',
    'src/index.ts -> src/modules/relay/catchUp/runtime',
    // Link commands need the webhook type until links owns its webhook port.
    'src/modules/links/commands/discord/AutolinkDiscordCommandHandler.ts -> src/modules/relay',
    'src/modules/links/commands/discord/LinkDiscordCommandHandler.ts -> src/modules/relay',
    'src/modules/links/commands/discord/UnlinkDiscordCommandHandler.ts -> src/modules/relay',
    'src/modules/links/commands/fluxer/AutolinkFluxerCommandHandler.ts -> src/modules/relay',
    'src/modules/links/commands/fluxer/LinkFluxerCommandHandler.ts -> src/modules/relay',
    'src/modules/links/commands/fluxer/UnlinkFluxerCommandHandler.ts -> src/modules/relay',
    // Feature modules use the add-on host until it moves into core.
    'src/modules/archive/fileFetch.ts -> src/addons/isolation',
    'src/modules/archive/members.ts -> src/addons/isolation',
    'src/modules/archive/module.ts -> src/addons/host',
    'src/modules/archive/module.ts -> src/addons/isolation',
    'src/modules/archive/module.ts -> src/addons/loop',
    'src/modules/archive/review.ts -> src/addons/isolation',
    'src/modules/archive/upkeep.ts -> src/addons/isolation',
    'src/modules/archive/walker.ts -> src/addons/isolation',
    'src/modules/fluxer-db/nameWriter.ts -> src/addons/isolation',
    'src/modules/name-sync/module.ts -> src/addons/host',
    'src/modules/name-sync/module.ts -> src/addons/isolation',
    'src/modules/name-sync/module.ts -> src/addons/loop',
    'src/modules/name-sync/sync.ts -> src/addons/isolation',
    'src/modules/guild-sync/apply.ts -> src/addons/isolation',
    'src/modules/guild-sync/assets.ts -> src/addons/host',
    'src/modules/guild-sync/cycle.ts -> src/addons/isolation',
    'src/modules/guild-sync/cycleGuard.ts -> src/addons/isolation',
    'src/modules/guild-sync/module.ts -> src/addons/host',
    'src/modules/guild-sync/module.ts -> src/addons/isolation',
    'src/modules/guild-sync/notices.ts -> src/addons/isolation',
    'src/modules/guild-sync/notifier.ts -> src/addons/host',
    'src/modules/guild-sync/readers/reader.ts -> src/addons/host',
    'src/modules/guild-sync/restoreCycle.ts -> src/addons/isolation',
    'src/modules/guild-sync/statusBoard.ts -> src/addons/isolation',
    'src/modules/guild-sync/threadResetJob.ts -> src/addons/host',
    'src/modules/guild-sync/threadResetJob.ts -> src/addons/isolation',
    'src/modules/guild-sync/writers/fluxer.ts -> src/addons/host',
    'src/modules/guild-sync/writers/writer.ts -> src/addons/host',
    'src/modules/history/archive.ts -> src/addons/isolation',
    'src/modules/history/backfill.ts -> src/addons/isolation',
    'src/modules/history/fixup.ts -> src/addons/isolation',
    'src/modules/history/importer.ts -> src/addons/isolation',
    'src/modules/history/mentionWork.ts -> src/addons/isolation',
    'src/modules/history/mirror.ts -> src/addons/isolation',
    'src/modules/history/module.ts -> src/addons/host',
    'src/modules/history/module.ts -> src/addons/isolation',
    'src/modules/history/module.ts -> src/addons/loop',
    'src/modules/history/survey.ts -> src/addons/isolation',
    'src/modules/identity/flow.ts -> src/addons/isolation',
    'src/modules/identity/moderationSync.ts -> src/addons/isolation',
    'src/modules/identity/module.ts -> src/addons/host',
    'src/modules/identity/module.ts -> src/addons/isolation',
    'src/modules/identity/module.ts -> src/addons/loop',
    'src/modules/identity/roleSync.ts -> src/addons/isolation',
    'src/modules/relay/catchUp/gate.ts -> src/addons/isolation',
    'src/modules/relay/catchUp/relayCatchUp.ts -> src/addons/isolation',
    'src/modules/relay/catchUp/runner.ts -> src/addons/host',
    'src/modules/relay/catchUp/runner.ts -> src/addons/isolation',
    'src/modules/relay/catchUp/runtime.ts -> src/addons/loop',
    'src/modules/relay/catchUp/runtime.ts -> src/addons/state',
    'src/modules/relay/fidelity/types.ts -> src/addons/isolation',
    'src/modules/relay/module.ts -> src/addons/host',
    'src/modules/relay/pinRelay.ts -> src/addons/isolation',
    'src/modules/relay/reactionRelay.ts -> src/addons/isolation',
    'src/modules/relay/types.ts -> src/addons/isolation',
    'src/modules/threads/threadCatchUp.ts -> src/addons/host',
    'src/modules/threads/threadCatchUp.ts -> src/addons/isolation',
    'src/modules/threads/threadCatchUpStart.ts -> src/addons/isolation',
    'src/modules/threads/threadMirror.ts -> src/addons/isolation',
    'src/modules/threads/threadRecovery.ts -> src/addons/isolation',
    'src/modules/threads/threadRelay.ts -> src/addons/isolation',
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
        assert.ok(typeOnly && coreExceptions.has(label), label);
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
    web: ['links', 'relay'],
};

function checkModule(
    from: string,
    target: string,
    to: string,
    typeOnly: boolean
) {
    const label = from + ' -> ' + to;
    if (moduleExceptions.has(label)) {
        if (
            from.startsWith('src/modules/links/') ||
            to === 'src/modules/history/types'
        )
            assert.ok(typeOnly, label);
        return;
    }
    const composition =
        from === 'src/main.ts' ||
        from === 'src/guild-sync/relayBridge.ts' ||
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
        checkModule(from, target, to, typeOnly);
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
    for (const label of [...coreExceptions, ...moduleExceptions])
        assert.ok(labels.has(label), 'Stale exception: ' + label);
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
