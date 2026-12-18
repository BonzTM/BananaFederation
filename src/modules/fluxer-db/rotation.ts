import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { ROTATION_INSTALLER_VERSION, rotationLayout } from './contract';
import { layoutDifference } from './layout';
import type { FluxerDb } from './pool';

type Reader = Pick<FluxerDb, 'rows'>;
const missing = 'Re-run deploy/fluxer-bridge.sql with -v webhook_rotation=on.';

export async function rotationProblem(db: Reader) {
    const result = await db.rows(
        `SELECT c.*,
        has_function_privilege(to_regprocedure(
        'bananafederation.rotate_webhook_token(text,text,text,text,boolean)'), 'EXECUTE') AS available,
        has_table_privilege('public.fluxer_kv','SELECT,UPDATE,INSERT,DELETE') AS direct
        FROM bananafederation.storage_contract() c`,
        []
    );
    const parsed = z
        .tuple([
            z.looseObject({
                installer_version: z.literal(ROTATION_INSTALLER_VERSION),
                available: z.literal(true),
                direct: z.literal(false),
                rotation_layout: z.unknown(),
            }),
        ])
        .safeParse(result);
    if (!parsed.success) return missing;
    const [row] = parsed.data;
    return layoutDifference(row) ||
        !isDeepStrictEqual(row.rotation_layout, rotationLayout)
        ? missing
        : null;
}

export async function rotate(
    db: Reader,
    guild: string,
    webhook: string,
    current: string,
    next: string,
    apply: boolean
) {
    const rows = await db.rows(
        'SELECT bananafederation.rotate_webhook_token($1,$2,$3,$4,$5) AS outcome',
        [guild, webhook, current, next, apply]
    );
    return z
        .tuple([
            z.object({
                outcome: z.enum(['already', 'rotated', 'would_rotate']),
            }),
        ])
        .parse(rows)[0].outcome;
}
