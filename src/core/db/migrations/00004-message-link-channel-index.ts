import { QueryTypes, type QueryInterface } from 'sequelize';
import type { Migration } from '../migrator';

async function indexState(qi: QueryInterface) {
    const [row] = await qi.sequelize.query<{
        valid: boolean;
        expected: boolean;
    }>(
        `SELECT i.indisvalid AS valid,
                i.indrelid = 'message_links'::regclass
                AND am.amname = 'btree'
                AND i.indpred IS NULL AND i.indnatts = 1
                AND pg_get_indexdef(i.indexrelid, 1, true) = '"channelLinkId"'
                AND (NOT i.indisvalid OR NOT i.indisunique) AS expected
         FROM pg_class c LEFT JOIN pg_index i ON i.indexrelid = c.oid
         LEFT JOIN pg_am am ON am.oid = c.relam
         WHERE c.oid = to_regclass('message_links_channel_link_id')`,
        { type: QueryTypes.SELECT }
    );
    if (!row) return 'missing';
    if (row.expected !== true) {
        throw new Error(
            'Conflicting message_links_channel_link_id definition: expected a non-unique btree index on message_links ("channelLinkId")'
        );
    }
    return row.valid ? 'valid' : 'invalid';
}

async function dropIndex(qi: QueryInterface) {
    await qi.sequelize.query(
        'DROP INDEX CONCURRENTLY IF EXISTS message_links_channel_link_id'
    );
}

function failureDetail(error: unknown) {
    const cause =
        error instanceof Error && 'original' in error ? error.original : error;
    if (!(cause instanceof Error)) return 'Unknown database error.';
    const code =
        'code' in cause && typeof cause.code === 'string'
            ? cause.code
            : undefined;
    const state = code ? ` (SQLSTATE ${code})` : '';
    const detail = cause.message + state;
    if (/statement timeout/i.test(cause.message)) {
        return (
            detail +
            '. The 60-second statement limit expired. Check table size and build duration before retrying.'
        );
    }
    if (code === '55P03' || /lock timeout/i.test(cause.message)) {
        return (
            detail +
            '. Retry after the long-running transaction or backup in the bridge database finishes.'
        );
    }
    return detail;
}

function buildFailure(
    cause: unknown,
    cleanupFailed = false,
    cleanup?: unknown
) {
    const detail = cleanupFailed ? ' Index cleanup also failed.' : '';
    const extra = cleanup === undefined ? '' : ' ' + failureDetail(cleanup);
    return Object.assign(
        new Error(
            'Could not build message_links_channel_link_id. ' +
                failureDetail(cause) +
                detail +
                extra
        ),
        { cause, cleanup }
    );
}

export const up: Migration = async ({ context: qi }) => {
    const state = await indexState(qi);
    if (state === 'valid') return;
    if (state === 'invalid') {
        try {
            await dropIndex(qi);
        } catch (error) {
            throw buildFailure(error, true);
        }
    }
    try {
        await qi.sequelize.query(
            'CREATE INDEX CONCURRENTLY IF NOT EXISTS message_links_channel_link_id ON message_links ("channelLinkId")'
        );
        if ((await indexState(qi)) !== 'valid')
            throw new Error('Index did not become valid');
    } catch (error) {
        try {
            if ((await indexState(qi)) === 'invalid') await dropIndex(qi);
        } catch (cleanup) {
            throw buildFailure(error, true, cleanup);
        }
        throw buildFailure(error);
    }
};

export const down: Migration = async ({ context: qi }) => {
    if ((await indexState(qi)) !== 'missing') await dropIndex(qi);
};
