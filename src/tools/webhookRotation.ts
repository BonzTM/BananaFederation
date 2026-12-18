import { z } from 'zod';
import { rotate, rotationProblem } from '../modules/fluxer-db/rotation';
import { id, save, selected, type Hook, type Store } from './rotationStore';
import type { RotationConnection } from '../modules/fluxer-db/pool';

const token = /^[A-Za-z0-9]{64}$/;
export interface RotationPorts extends Store {
    busy: () => Promise<boolean>;
    open: () => RotationConnection;
    generate: () => string;
    get: typeof fetch;
    write: (line: string) => void;
}

// fluxer-release@2026.1130.3209 api/utils/RandomUtils.ts randomFromAlphabet.
// Fail closed if even 256 draws cannot supply 64 accepted bytes.
export function generateToken(bytes: Uint8Array) {
    const alphabet =
        'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const limit = 256 - (256 % alphabet.length);
    let value = '';
    for (const byte of bytes.subarray(0, 256)) {
        if (byte < limit) value += alphabet.charAt(byte % alphabet.length);
        if (value.length === 64) return value;
    }
    throw new Error('Insufficient entropy');
}

export function parseRotation(args: string[]) {
    const rest = [...args];
    function flag(name: string) {
        const index = rest.indexOf(name);
        if (index < 0) return false;
        rest.splice(index, 1);
        return true;
    }
    const apply = flag('--apply'),
        recover = flag('--recover'),
        check = flag('--check-api');
    if (check && !apply) throw new Error('Expected --apply');
    const selection = z
        .union([
            z.tuple([z.literal('--all')]),
            z.tuple([z.literal('--link'), z.uuid()]),
            z.tuple([z.literal('--fluxer-channel'), id]),
            z.tuple([z.literal('--webhook'), id]),
        ])
        .parse(rest);
    return { apply: apply || recover, recover, check, selection };
}
type Options = ReturnType<typeof parseRotation>;

function state(error: unknown) {
    const wrapped = error as {
        parent?: unknown;
        original?: unknown;
        cause?: unknown;
    };
    const cause =
        wrapped?.parent ?? wrapped?.original ?? wrapped?.cause ?? error;
    return z
        .object({ code: z.string().regex(/^[A-Z0-9]{5}$/) })
        .safeParse(cause).data?.code;
}

function counts(hooks: Hook[]) {
    return {
        webhooks: hooks.length,
        invalid: hooks.filter((h) => !token.test(h.current)).length,
        pending: hooks.filter((h) => h.pending !== null).length,
        history: hooks.filter((h) => h.jobs > 0).length,
        links: hooks.reduce((n, h) => n + h.links, 0),
        sharedLinks: hooks.reduce((n, h) => n + (h.links > 1 ? h.links : 0), 0),
        conflicts: hooks.filter((h) => h.conflict).length,
    };
}

async function verify(
    ports: RotationPorts,
    base: string,
    l: Hook,
    next: string
) {
    async function get(value: string, live = false) {
        const response = await ports.get(
            `${base}/webhooks/${l.webhook}/${value}`,
            {
                method: 'GET',
                redirect: 'error',
                signal: AbortSignal.timeout(5000),
            }
        );
        if (live && response.status === 200)
            z.object({ id: z.literal(l.webhook) }).parse(await response.json());
        else await response.body?.cancel();
        return response.status;
    }
    try {
        const old = await get(l.current);
        const random = await get(ports.generate());
        const current = await get(next, true);
        return (
            (old === 404 || old === 401 || old === 403) &&
            old === random &&
            current === 200
        );
    } catch {
        return false;
    }
}

type Result = { outcome: string; reason?: string };
async function finish(
    ports: RotationPorts,
    db: RotationConnection,
    l: Hook,
    next: string,
    api?: string
): Promise<Result> {
    await save(ports, l, next, 'finish');
    try {
        if (
            (await rotate(db, l.guild, l.webhook, l.current, next, false)) !==
            'already'
        )
            return { outcome: 'unconfirmed', reason: 'unexpected_probe' };
    } catch (error) {
        const code = state(error);
        return {
            outcome: code === 'BF011' ? 'old_key_returned' : 'unconfirmed',
            reason: code ?? 'probe_failed',
        };
    }
    if (api && !(await verify(ports, api, l, next)))
        return { outcome: 'api_failed', reason: 'verification_failed' };
    return { outcome: 'rotated' };
}

async function recover(
    ports: RotationPorts,
    l: Hook,
    next: string,
    api?: string,
    failure?: string
): Promise<Result> {
    const fresh = ports.open();
    try {
        const status = await fresh.locked(l.webhook, async (reader) => {
            const probe = await rotate(
                reader,
                l.guild,
                l.webhook,
                l.current,
                next,
                false
            );
            if (probe === 'would_rotate') await save(ports, l, next, 'clear');
            return probe;
        });
        if (status === 'already')
            return await finish(ports, fresh, l, next, api);
        if (status === 'would_rotate')
            return { outcome: 'cleared', reason: failure };
        return { outcome: 'uncertain', reason: 'unexpected_probe' };
    } finally {
        await fresh.close();
    }
}

// Only server rejections that establish rollback. Transport, cancellation and
// unknown completion codes must go through a fresh locked probe.
const definiteRollback = new Set([
    'BF010', // Webhook guard refusal
    'BF011', // Guard or uniqueness refusal
    '55P03', // Server lock timeout
    '23502', // NOT NULL violation
    '23503', // Foreign key violation
    '23505', // Unique violation
    '23514', // Check violation
    '23P01', // Exclusion violation
    'P0001', // Explicit function exception
    '40001', // Serialization failure
    '40P01', // Serialization abort or deadlock victim
    '42501', // Permission denied
    '42883', // Permission denied or missing function
]);

async function applyRotation(
    ports: RotationPorts,
    db: RotationConnection,
    l: Hook,
    next: string,
    api?: string
): Promise<Result> {
    let staged = false;
    try {
        // Acquire before staging. Even a call delayed in transit belongs to
        // this already locked transaction until commit or disconnect.
        const status = await db.locked(l.webhook, async (reader) => {
            await save(ports, l, next, 'stage');
            staged = true;
            return rotate(reader, l.guild, l.webhook, l.current, next, true);
        });
        if (status === 'would_rotate')
            return recover(ports, l, next, api, 'unexpected_apply');
    } catch (error) {
        if (!staged) throw error;
        const code = state(error);
        if (!code || !definiteRollback.has(code))
            return recover(ports, l, next, api, code ?? 'connection_lost');
        await save(ports, l, next, 'clear');
        return { outcome: 'cleared', reason: code };
    }
    return finish(ports, db, l, next, api);
}

async function attempt(
    ports: RotationPorts,
    db: RotationConnection,
    l: Hook,
    options: Options,
    api?: string
): Promise<Result> {
    if (l.conflict)
        return { outcome: 'refused', reason: 'credential_conflict' };
    if (!l.guild) return { outcome: 'refused', reason: 'missing_guild' };
    if (!token.test(l.current))
        return { outcome: 'refused', reason: 'invalid_token' };
    if (!options.recover && l.pending !== null)
        return { outcome: 'refused', reason: 'pending' };
    const next = l.pending ?? ports.generate();
    if (!token.test(next) || next === l.current)
        return { outcome: 'refused', reason: 'invalid_candidate' };
    if (options.recover) return recover(ports, l, next, api);
    const probe = await rotate(db, l.guild, l.webhook, l.current, next, false);
    if (probe !== 'would_rotate')
        return { outcome: 'refused', reason: 'unexpected_probe' };
    if (!options.apply) return { outcome: probe };
    return applyRotation(ports, db, l, next, api);
}

function summary(l: Hook) {
    return {
        storage:
            l.links && l.jobs
                ? 'both'
                : l.jobs
                  ? 'history'
                  : l.links
                    ? 'link'
                    : 'pending',
        links: l.links,
        jobs: l.jobs,
        link: l.link,
        channel: l.channel,
        webhook: l.webhook,
    };
}

async function report(
    ports: RotationPorts,
    db: RotationConnection,
    l: Hook,
    options: Options,
    problem: string | null,
    api?: string
) {
    const result = problem
        ? {
              outcome: 'refused',
              reason: 'rotation_unavailable',
              action: 'Check the bridge role and layout. Re-run deploy/fluxer-bridge.sql with -v webhook_rotation=on.',
          }
        : await attempt(
              ports,
              db,
              l,
              options,
              options.check ? api : undefined
          ).catch((error) => ({
              outcome: 'uncertain',
              reason: state(error) ?? 'operation_failed',
          }));

    ports.write(
        JSON.stringify({
            ...summary(l),
            ...result,
        })
    );
    return result.reason;
}

export async function runRotation(
    ports: RotationPorts,
    options: Options,
    api?: string
) {
    let exit = 1;
    try {
        if (options.check && !api) throw new Error('Missing API');
        if (await ports.busy()) {
            ports.write('{"reason":"other_sessions"}');
            return 1;
        }
        const links = await selected(ports.query, options);
        ports.write(JSON.stringify(counts(links)));
        if (!links.length) return options.selection[0] === '--all' ? 0 : 2;
        const db = ports.open();
        try {
            const problem = await rotationProblem(db);
            exit = 0;
            for (const l of links) {
                if (await report(ports, db, l, options, problem, api)) exit = 2;
            }
        } finally {
            await db.close();
        }
        return exit;
    } catch (error) {
        ports.write(
            JSON.stringify({
                reason: state(error) ?? 'database_failure',
                action: 'Check database connectivity, bridge role grants and installer version 3 with -v webhook_rotation=on.',
            })
        );
        return exit === 1 ? 1 : 2;
    }
}
