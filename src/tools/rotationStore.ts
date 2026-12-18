import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import { z } from 'zod';

type Query = (sql: string, bind: unknown[]) => Promise<unknown[]>;
export interface Store {
    query: Query;
    transaction: (work: (query: Query) => Promise<void>) => Promise<void>;
}
export function bridgeStore(db: Sequelize): Store {
    const query =
        (transaction?: Transaction): Query =>
        (sql, bind) =>
            db.query(sql, { transaction, bind, type: QueryTypes.SELECT });
    return {
        query: query(),
        transaction: (work) => db.transaction((tx) => work(query(tx))),
    };
}

export const id = z.string().regex(/^[0-9]{1,19}$/);
const ref = z.object({
    link: z.uuid().nullable(),
    channel: id.nullable(),
    webhook: id,
    guild: id.nullable(),
    current: z.string().nullable(),
    pending: z.string().nullable(),
});
type Ref = z.infer<typeof ref>;
export type Hook = Omit<Ref, 'current' | 'guild'> & {
    current: string;
    guild: string;
    links: number;
    jobs: number;
    history: boolean;
    conflict: boolean;
};
const historySql = `UNION ALL SELECT NULL::uuid,"fluxerId","importWebhookId","importWebhookToken","guildLinkId"
    FROM addon_history_jobs WHERE "importWebhookId" IS NOT NULL`;

async function references(query: Query) {
    const [{ present }] = z
        .tuple([z.object({ present: z.boolean() })])
        .parse(
            await query(
                "SELECT to_regclass('public.addon_history_jobs') IS NOT NULL AS present",
                []
            )
        );
    const rows = z.array(ref).parse(
        await query(
            `WITH refs AS (
        SELECT id AS link,"fluxerChannelId" AS channel,"fluxerWebhookId" AS webhook,"fluxerWebhookToken" AS current,"guildLinkId"
        FROM channel_links ${present ? historySql : ''})
        SELECT r.link,r.channel,coalesce(r.webhook,p."webhookId") AS webhook,r.current,
        g."fluxerGuildId" AS guild,p."pendingToken" AS pending
        FROM refs r FULL JOIN fluxer_webhook_rotations p ON p."webhookId"=r.webhook
        LEFT JOIN guild_links g ON g.id=r."guildLinkId" ORDER BY 3,r.link`,
            []
        )
    );
    return { rows, present };
}

function group(rows: Ref[], history: boolean) {
    const hooks = new Map<string, Hook>();
    for (const r of rows) {
        const current = r.current ?? '',
            guild = r.guild ?? '';
        const h = hooks.get(r.webhook) ?? {
            ...r,
            current,
            guild,
            history,
            links: 0,
            jobs: 0,
            conflict: false,
        };
        if (r.link) h.links++;
        else if (r.guild !== null || r.current !== null) h.jobs++;
        if (h.current !== current || h.guild !== guild) h.conflict = true;
        hooks.set(r.webhook, h);
    }
    return hooks;
}

export async function selected(
    query: Query,
    {
        selection: [key, value],
        recover,
    }: { selection: string[]; recover: boolean }
) {
    const { rows, present } = await references(query);
    const hooks = group(rows, present);
    const ids = new Set(
        rows
            .filter(
                (r) =>
                    key === '--all' ||
                    (key === '--link'
                        ? r.link
                        : key === '--webhook'
                          ? r.webhook
                          : r.channel) === value
            )
            .map((r) => r.webhook)
    );
    return [...hooks.values()].filter(
        (h) => ids.has(h.webhook) && (!recover || h.pending !== null)
    );
}

type Action = 'stage' | 'clear' | 'finish';
const one = z.tuple([z.object({ ok: z.literal(1) })]);
async function checkStore(
    query: Query,
    h: Hook,
    history: boolean,
    next: string,
    action: Action
) {
    const table = history ? 'addon_history_jobs' : 'channel_links';
    const key = history ? '"importWebhookId"' : '"fluxerWebhookId"';
    const field = history ? '"importWebhookToken"' : '"fluxerWebhookToken"';
    const expected = history ? h.jobs : h.links;
    const bind = [h.webhook, h.current];
    const [row] = z
        .tuple([z.object({ total: z.int(), matching: z.int() })])
        .parse(
            await query(
                `SELECT count(*)::int AS total,count(*) FILTER (WHERE ${field}=$2)::int AS matching FROM ${table} WHERE ${key}=$1`,
                bind
            )
        );
    if (
        row.total !== expected ||
        (action !== 'finish' && row.matching !== expected)
    )
        throw new Error('Credential changed');
    if (action !== 'finish') return;
    z.array(z.object({ ok: z.literal(1) }))
        .length(expected)
        .parse(
            await query(
                `UPDATE ${table} SET ${field}=$3 WHERE ${key}=$1 AND ${field}=$2 RETURNING 1 AS ok`,
                [...bind, next]
            )
        );
}

export function save(store: Store, h: Hook, next: string, action: Action) {
    return store.transaction(async (query) => {
        // Block inserts as well as edits while checking the entire reference set.
        await query(
            `LOCK TABLE channel_links${h.history ? ',addon_history_jobs' : ''} IN SHARE ROW EXCLUSIVE MODE`,
            []
        );
        await checkStore(query, h, false, next, action);
        if (h.history) await checkStore(query, h, true, next, action);
        const sql =
            action === 'stage'
                ? 'INSERT INTO fluxer_webhook_rotations ("webhookId","pendingToken") VALUES ($1,$2) ON CONFLICT DO NOTHING'
                : 'DELETE FROM fluxer_webhook_rotations WHERE "webhookId"=$1 AND "pendingToken"=$2';
        one.parse(await query(sql + ' RETURNING 1 AS ok', [h.webhook, next]));
    });
}
