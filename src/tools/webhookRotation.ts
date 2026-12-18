import { z } from 'zod';
import { rotate, rotationProblem } from '../modules/fluxer-db/rotation';
import type { FluxerDb } from '../modules/fluxer-db/pool';

const id = z.string().regex(/^[0-9]{1,19}$/);
const token = /^[A-Za-z0-9]{64}$/;
const linkSchema = z.object({
    link: z.uuid(),
    channel: id,
    webhook: id,
    guild: id.nullable().transform((value) => value ?? ''),
    current: z.string(),
    pending: z.string().nullable(),
});
type Link = z.infer<typeof linkSchema>;
type Query = (sql: string, bind: unknown[]) => Promise<unknown[]>;
export interface RotationPorts {
    query: Query;
    busy: () => Promise<boolean>;
    open: () => FluxerDb;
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

async function selected(
    query: Query,
    { selection: [key, value], recover }: Options
) {
    const filter =
        key === '--link'
            ? 'c.id=$1'
            : key === '--fluxer-channel'
              ? 'c."fluxerChannelId"=$1'
              : 'TRUE';
    return z.array(linkSchema).parse(
        await query(
            `SELECT c.id AS link,c."fluxerChannelId" AS channel,
        c."fluxerWebhookId" AS webhook,g."fluxerGuildId" AS guild,c."fluxerWebhookToken" AS current,
        c."fluxerWebhookTokenPending" AS pending FROM channel_links c LEFT JOIN guild_links g ON g.id=c."guildLinkId"
        WHERE ${filter} ${recover ? 'AND c."fluxerWebhookTokenPending" IS NOT NULL' : ''} ORDER BY c.id`,
            value ? [value] : []
        )
    );
}

async function counts(query: Query, links: Link[]) {
    const [table] = z
        .tuple([z.object({ present: z.boolean() })])
        .parse(
            await query(
                "SELECT to_regclass('public.addon_history_jobs') IS NOT NULL AS present",
                []
            )
        );
    const history = table.present
        ? z
              .tuple([z.object({ n: z.int().nonnegative() })])
              .parse(
                  await query(
                      'SELECT count(DISTINCT "importWebhookId")::int AS n FROM addon_history_jobs WHERE "importWebhookToken" IS NOT NULL',
                      []
                  )
              )[0].n
        : 0;
    return {
        invalid: links.filter((l) => !token.test(l.current)).length,
        pending: links.filter((l) => l.pending !== null).length,
        history,
    };
}

async function save(
    query: Query,
    l: Link,
    next: string,
    action: 'stage' | 'clear' | 'finish'
) {
    const sql =
        action === 'stage'
            ? `"fluxerWebhookTokenPending"=$3 WHERE id=$1 AND "fluxerWebhookToken"=$2 AND "fluxerWebhookTokenPending" IS NULL`
            : `${action === 'finish' ? '"fluxerWebhookToken"=$3,' : ''}"fluxerWebhookTokenPending"=NULL
    WHERE id=$1 AND "fluxerWebhookToken"=$2 AND "fluxerWebhookTokenPending"=$3`;
    z.tuple([z.object({ id: z.literal(l.link) })]).parse(
        await query('UPDATE channel_links SET ' + sql + ' RETURNING id', [
            l.link,
            l.current,
            next,
        ])
    );
}

async function verify(
    ports: RotationPorts,
    base: string,
    l: Link,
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
    db: FluxerDb,
    l: Link,
    next: string,
    api?: string
): Promise<Result> {
    await save(ports.query, l, next, 'finish');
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
    l: Link,
    next: string,
    api?: string,
    failure?: string
): Promise<Result> {
    const fresh = ports.open();
    try {
        // Wait for a timed-out apply to commit or abort. Probe with a new snapshot.
        await fresh.rows('SELECT pg_advisory_xact_lock($1::bigint)', [
            l.webhook,
        ]);
        const status = await rotate(
            fresh,
            l.guild,
            l.webhook,
            l.current,
            next,
            false
        );
        if (status === 'already')
            return await finish(ports, fresh, l, next, api);
        if (status !== 'would_rotate')
            return { outcome: 'uncertain', reason: 'unexpected_probe' };
        await save(ports.query, l, next, 'clear');
        return { outcome: 'cleared', reason: failure };
    } finally {
        await fresh.close();
    }
}

async function applyRotation(
    ports: RotationPorts,
    db: FluxerDb,
    l: Link,
    next: string,
    api?: string
): Promise<Result> {
    await save(ports.query, l, next, 'stage');
    try {
        const status = await rotate(
            db,
            l.guild,
            l.webhook,
            l.current,
            next,
            true
        );
        if (status === 'would_rotate')
            return recover(ports, l, next, api, 'unexpected_apply');
    } catch (error) {
        const code = state(error);
        if (
            !code ||
            !/^(BF01[01]|55P03|23...|P0001|40001|40P01|42501|42883)$/.test(code)
        )
            return recover(ports, l, next, api, code ?? 'connection_lost');
        await save(ports.query, l, next, 'clear');
        return { outcome: 'cleared', reason: code };
    }
    return finish(ports, db, l, next, api);
}

async function attempt(
    ports: RotationPorts,
    db: FluxerDb,
    l: Link,
    options: Options,
    api?: string
): Promise<Result> {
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

async function report(
    ports: RotationPorts,
    db: FluxerDb,
    l: Link,
    options: Options,
    problem: string | null,
    api?: string
) {
    const result = problem
        ? { outcome: 'refused', reason: 'rotation_unavailable' }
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
            link: l.link,
            channel: l.channel,
            webhook: l.webhook,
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
        if (!options.apply)
            ports.write(JSON.stringify(await counts(ports.query, links)));
        if (!links.length) return 0;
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
            JSON.stringify({ reason: state(error) ?? 'database_failure' })
        );
        return exit === 1 ? 1 : 2;
    }
}
