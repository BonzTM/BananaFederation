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
export async function checkFluxerLayout(db: Sequelize): Promise<void> {
    const [layout] = await db.query<{ compatible: boolean }>(
        `SELECT to_regclass('fluxer_kv') = to_regclass('public.fluxer_kv')
         AND (SELECT jsonb_object_agg(attname, format_type(atttypid, atttypmod))
              FROM pg_attribute WHERE attrelid=to_regclass('public.fluxer_kv')
                AND attnum>0 AND NOT attisdropped) =
            '{"table_name":"text","partition_key":"text","row_key":"text",
              "row_data":"jsonb","expires_at":"timestamp with time zone",
              "updated_at":"timestamp with time zone","sort_id":"bigint"}'::jsonb
         AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.fluxer_kv')
                     AND contype='p' AND pg_get_constraintdef(oid)='PRIMARY KEY (table_name, row_key)')
         AS compatible`,
        { type: QueryTypes.SELECT }
    );
    if (layout?.compatible !== true)
        throw new Error(
            'Unsupported Fluxer storage layout. Review the adapter before continuing.'
        );
}
