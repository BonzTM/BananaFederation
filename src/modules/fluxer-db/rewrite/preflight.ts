import { STORAGE, UNMOVED_MESSAGE_TABLES } from '../contract';
import { layoutDifference } from '../layout';
import { QueryTypes, type Sequelize } from 'sequelize';

const operations = ['--threads', '--thread-files', '--buckets'] as const;

/** Validate the entire command before opening either database. */
export function parseRewrite(args: readonly string[]) {
    if (args.length > 2 || new Set(args).size !== args.length)
        throw new Error('Invalid rewrite arguments');
    const modes = operations.filter((flag) => args.includes(flag));
    const apply = args.includes('--apply');
    if (modes.length > 1 || args.length !== modes.length + Number(apply))
        throw new Error('Choose a single rewrite operation');
    const mode = modes[0] ?? '--messages';
    if (mode === '--thread-files' && apply)
        throw new Error('File listing is read-only');
    if (mode === '--buckets' && !apply)
        throw new Error('Bucket maintenance requires --apply');
    return { mode, apply };
}

/** Reject a shadow relation, an unexpected row layout or a different key. */
export async function checkFluxerLayout(
    db: Sequelize,
    options: ReturnType<typeof parseRewrite>
): Promise<string | null> {
    const [layout] = await db.query<{ resolved: boolean }>(
        `SELECT to_regclass($1) = to_regclass($2) AS resolved,
            (SELECT jsonb_object_agg(attname, format_type(atttypid, atttypmod))
             FROM pg_attribute WHERE attrelid=to_regclass($2)
             AND attnum>0 AND NOT attisdropped) AS column_types,
            (SELECT pg_get_constraintdef(oid) FROM pg_constraint
             WHERE conrelid=to_regclass($2) AND contype='p') AS primary_key`,
        {
            type: QueryTypes.SELECT,
            bind: [STORAGE.relation.split('.')[1], STORAGE.relation],
        }
    );
    if (layout?.resolved !== true || layoutDifference(layout))
        throw new Error(
            'Unsupported Fluxer storage layout. Review the adapter before continuing.'
        );
    if (options.mode === '--buckets') return null;

    const found = await db.query<{ t: string }>(
        `SELECT t FROM unnest($1::text[]) AS t
         WHERE (SELECT 1 FROM fluxer_kv WHERE table_name = t LIMIT 1) IS NOT NULL`,
        { type: QueryTypes.SELECT, bind: [UNMOVED_MESSAGE_TABLES] }
    );
    if (!found.length) return null;
    const tables = found.map(({ t }) => t).join(', ');
    const problem = `Fluxer is newer than this tool supports. It cannot move records in ${tables}. ID moves require fluxer-release@2026.1130.3209.`;
    if (options.apply) throw new Error(problem);
    return problem;
}
