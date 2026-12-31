// Starts the built bridge against stand-ins for Discord and Fluxer, uses it as an
// admin and two members do, and keeps the evidence.
//
// Usage: node test/runtime/verify.mjs          run every check, then stop
//        node test/runtime/verify.mjs --keep   link the channels and stay up
//   APP_DIR=<path>       drive this checkout, for example one of the base commit.
//                        It needs node_modules and dist
//   EVIDENCE_DIR=<path>  keep the evidence here (default: a new temporary folder)
//
// Exit 0: every check passed. Exit 1: a check failed. Exit 2: it could not run.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Platform } from './platforms.mjs';

const POSTGRES =
    'postgres:16.16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d';
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const app = path.resolve(process.env.APP_DIR || repo);
// Obviously fake. The Discord library wants three parts.
const DISCORD_TOKEN = 'fake-discord.token.never-valid';
const FLUXER_TOKEN = 'fake-fluxer-token-never-valid';
const container = `bf-verify-${process.pid}`;
const discord = new Platform('discord');
const fluxer = new Platform('fluxer');

let bridge = null;
let failed = false;

class CannotRun extends Error {}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-verify.'));
const evidence =
    process.env.EVIDENCE_DIR ||
    fs.mkdtempSync(path.join(os.tmpdir(), 'bf-evidence.'));
const results = path.join(evidence, 'results.tsv');
const log = path.join(evidence, 'bridge.log');

function keep(name, data) {
    fs.writeFileSync(
        path.join(evidence, name),
        JSON.stringify(data ?? null, null, 2)
    );
}

function record(passed, name, file) {
    if (!passed) failed = true;
    const line = `${passed ? 'PASS' : 'FAIL'}\t${name}\t${file}`;
    console.log(line);
    fs.appendFileSync(results, `${line}\n`);
}

/** Wait until find returns something. Returns undefined when it never does. */
async function until(find, seconds = 10) {
    const deadline = Date.now() + seconds * 1000;
    while (Date.now() < deadline) {
        const found = await find();
        if (found) return found;
        await sleep(50);
    }
    return undefined;
}

/** Keep what find returned, and record whether it returned anything. */
async function check(name, file, find, seconds) {
    const found = await until(find, seconds);
    keep(file, found);
    record(Boolean(found), name, file);
    return found;
}

// --- Start and stop ---

function docker(...args) {
    return execFileSync('docker', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 60_000,
    }).trim();
}

function answers(...args) {
    try {
        docker(...args);
        return true;
    } catch {
        return false;
    }
}

async function startPostgres() {
    const settings = ['-e', 'POSTGRES_PASSWORD=fixture'];
    docker(
        ...['run', '-d', '--rm', '--name', container],
        ...['-p', '127.0.0.1::5432', ...settings, POSTGRES]
    );
    // -h 127.0.0.1 skips the server that only runs the init scripts.
    const probe = ['pg_isready', '-q', '-h', '127.0.0.1', '-U', 'postgres'];
    const ready = await until(() => answers('exec', container, ...probe), 60);
    if (!ready) throw new CannotRun('PostgreSQL was not ready');
    return docker('port', container, '5432/tcp').split(/[\n:]/)[1];
}

async function freePort() {
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    await new Promise((resolve) => server.close(resolve));
    return port;
}

/** Only these settings reach the bridge. A developer's shell can hold real tokens. */
async function settings() {
    const config = path.join(work, 'config');
    fs.mkdirSync(config);
    return {
        PATH: process.env.PATH,
        HOME: work,
        NODE_ENV: 'production',
        VERIFY_APP: app,
        VERIFY_DISCORD_API: discord.origin,
        BF_CONFIG_PATH: config,
        BF_DISCORD_TOKEN: DISCORD_TOKEN,
        BF_DISCORD_APP_ID: discord.bot.id,
        BF_FLUXER_TOKEN: FLUXER_TOKEN,
        BF_FLUXER_APP_ID: fluxer.bot.id,
        BF_FLUXER_API_URL: fluxer.origin,
        BF_FLUXER_BASE_URL: fluxer.origin,
        BF_DB_DIALECT: 'postgres',
        BF_DB_HOST: '127.0.0.1',
        BF_DB_PORT: await startPostgres(),
        BF_DB_NAME: 'postgres',
        BF_DB_USER: 'postgres',
        BF_DB_PASS: 'fixture',
        BF_METRICS_PORT: String(await freePort()),
    };
}

async function startBridge(env) {
    const output = fs.openSync(log, 'a');
    // The work folder has no .env, so the bridge cannot read a real one.
    bridge = spawn(
        process.execPath,
        [
            '--import',
            path.join(here, 'redirect.mjs'),
            path.join(app, 'dist/main.js'),
        ],
        { cwd: work, env, stdio: ['ignore', output, output] }
    );
    fs.closeSync(output);
    const port = env.BF_METRICS_PORT;
    const ready = await until(async () => {
        if (bridge.exitCode !== null) throw new CannotRun(`see ${log}`);
        const response = await fetch(`http://127.0.0.1:${port}/readyz`).catch(
            () => null
        );
        return response?.status === 204;
    }, 40);
    if (!ready) throw new CannotRun(`the bridge was not ready; see ${log}`);
}

/** Returns how the process ended, or undefined when it had to be killed. */
async function stopBridge() {
    if (!bridge) return undefined;
    const child = bridge;
    bridge = null;
    const ended = () => child.exitCode !== null || child.signalCode !== null;
    child.kill('SIGTERM');
    const clean = await until(ended, 12);
    if (!clean) child.kill('SIGKILL');
    await until(ended, 5);
    return clean && { code: child.exitCode, signal: child.signalCode };
}

async function cleanup() {
    await stopBridge();
    discord.close();
    fluxer.close();
    answers('rm', '-f', container);
    fs.rmSync(work, { recursive: true, force: true });
}

// --- What people do ---

const all = (platform) => [...platform.messages.values()];
const copies = (platform, text) =>
    all(platform).filter((m) => m.webhook_id && m.content.includes(text));

/** Say a command, and wait for the answer of the bot. */
async function command(platform, author, text) {
    const before = new Set(platform.messages.keys());
    platform.say(author, `!b ${text}`);
    const answer = await until(() =>
        all(platform).find(
            (m) => m.author === platform.bot && !before.has(m.id)
        )
    );
    return JSON.stringify(answer?.embeds ?? answer ?? '');
}

async function driveLinking() {
    const refused = await command(
        discord,
        discord.member,
        `link ${fluxer.guildId}`
    );
    keep('link-refused.json', refused);
    const offer = await command(
        discord,
        discord.admin,
        `link ${fluxer.guildId}`
    );
    const code = /link accept ([A-Z0-9]{8})/.exec(offer)?.[1];
    record(
        Boolean(refused && code && !/link accept/.test(refused)),
        'linking: a member gets no code, and an admin gets one',
        'link-refused.json'
    );
    const accepted = await command(fluxer, fluxer.admin, `link accept ${code}`);
    keep('link-accepted.json', accepted);
    record(
        accepted.includes('now bridged'),
        'linking: the other admin accepts the code',
        'link-accepted.json'
    );
    await command(discord, discord.admin, `link ${fluxer.channelId}`);
    await command(discord, discord.admin, 'link confirm');
    await check(
        'linking: both channels have a webhook',
        'webhooks.json',
        () =>
            discord.webhooks.size === 1 &&
            fluxer.webhooks.size === 1 && [
                discord.webhooks.size,
                fluxer.webhooks.size,
            ]
    );
}

/** A message, its edit and its deletion, from one platform to the other. */
async function driveRelay(from, to) {
    const name = `${from.name} to ${to.name}`;
    const file = `${from.name}-${to.name}`;
    const text = `hello from ${from.name}`;
    const message = from.say(from.member, text);
    await check(
        `${name}: the copy has the text and the name of the sender`,
        `${file}-copy.json`,
        () =>
            copies(to, text).find((m) =>
                m.author.username.includes(from.member.username)
            )
    );
    from.edit(message, `${text}, corrected`);
    await check(`${name}: an edit reaches the copy`, `${file}-edit.json`, () =>
        copies(to, `${text}, corrected`).at(0)
    );
    // The copy is a message too. A bridge that relays it again never stops.
    await sleep(500);
    keep(`${file}-count.json`, [
        copies(from, text).length,
        copies(to, text).length,
    ]);
    record(
        copies(from, text).length === 0 && copies(to, text).length === 1,
        `${name}: there is one copy, and it does not come back`,
        `${file}-count.json`
    );
    from.remove(message);
    await check(
        `${name}: a deletion removes the copy`,
        `${file}-delete.json`,
        () => copies(to, text).length === 0 && 'removed'
    );
}

/** People keep writing while the bridge is down. */
async function driveRestart(env) {
    const ended = await stopBridge();
    keep('stop.json', ended);
    record(
        Boolean(ended),
        'stop: SIGTERM ends the bridge in time',
        'stop.json'
    );
    discord.say(discord.member, 'written while the bridge was down');
    await startBridge(env);
    await check(
        'restart: a missed message arrives',
        'catch-up.json',
        () => copies(fluxer, 'while the bridge was down').at(0),
        20
    );
    discord.say(discord.member, 'written after the restart');
    await until(() => copies(fluxer, 'after the restart').at(0));
    const count = [
        copies(fluxer, 'while the bridge was down').length,
        copies(fluxer, 'after the restart').length,
    ];
    keep('catch-up-count.json', count);
    record(
        count.every((n) => n === 1),
        'restart: the missed message and the next one arrive once',
        'catch-up-count.json'
    );
}

function checkTraces() {
    const text = fs.readFileSync(log, 'utf8');
    const secrets = [
        DISCORD_TOKEN,
        FLUXER_TOKEN,
        ...[discord, fluxer].flatMap((p) =>
            [...p.webhooks.values()].map((hook) => hook.token)
        ),
    ];
    // The control: the log is not empty, and there were webhook tokens to leak.
    record(
        text.includes('Startup complete') &&
            secrets.length === 4 &&
            !secrets.some((secret) => text.includes(secret)),
        'log: no bot or webhook token is in the log',
        'bridge.log'
    );
    const unknown = [...discord.unknown, ...fluxer.unknown];
    keep('unknown-routes.json', unknown);
    record(
        unknown.length === 0,
        'stand-ins: the bridge used no route that they lack',
        'unknown-routes.json'
    );
}

async function main() {
    fs.mkdirSync(evidence, { recursive: true });
    fs.writeFileSync(results, '');
    fs.writeFileSync(log, '');
    const stayUp = process.argv[2] === '--keep';
    if (process.argv.length > (stayUp ? 3 : 2))
        throw new CannotRun('unknown argument');
    if (app === repo) {
        const tsc = path.join(repo, 'node_modules/typescript/bin/tsc');
        execFileSync(process.execPath, [tsc], { cwd: repo, stdio: 'inherit' });
    }
    await Promise.all([discord.listen(), fluxer.listen()]);
    const env = await settings();
    await startBridge(env);
    await driveLinking();
    if (stayUp) {
        console.log(`ready: http://127.0.0.1:${env.BF_METRICS_PORT}/readyz`);
        console.log(`log and evidence: ${evidence}`);
        await until(() => bridge.exitCode !== null, 24 * 3600);
        return;
    }
    await driveRelay(discord, fluxer);
    await driveRelay(fluxer, discord);
    await driveRestart(env);
    checkTraces();
    console.log(`evidence: ${evidence}`);
}

for (const signal of ['SIGINT', 'SIGTERM'])
    process.on(signal, () => void cleanup().then(() => process.exit(130)));
try {
    await main();
} catch (error) {
    console.error(`verify-runtime: ${error.message}`);
    process.exitCode = 2;
}
await cleanup();
process.exit(process.exitCode ?? (failed ? 1 : 0));
