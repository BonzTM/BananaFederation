import { QueryTypes, type Sequelize } from 'sequelize';
import { TABLES } from '../../core/db/schema';
import { MAX_FILE_BYTES, SHA256 } from './files';

const files = TABLES.archiveFiles;
const messages = TABLES.archiveMessages;
export const AUDIT_BATCH = 256;

function count(input: unknown) {
    if (
        typeof input !== 'string' ||
        !/^\d+$/.test(input) ||
        !Number.isSafeInteger(Number(input))
    )
        throw new Error('Invalid archive count');
    return Number(input);
}

// Project counts only. Raw Discord payloads, URLs, usernames and filenames
// stay in PostgreSQL even when a reference is broken.
async function fileCounts(db: Sequelize, prefix: string) {
    const [row] = await db.query<Record<string, unknown>>(
        `SELECT
          count(DISTINCT sha256) FILTER (WHERE status='stored' AND sha256 ~ '^[0-9a-f]{64}$' AND sha256 LIKE $1) AS blobs,
          count(*) FILTER (WHERE status='stored') AS stored,
          count(*) FILTER (WHERE status='pending') AS pending,
          count(*) FILTER (WHERE status='failed') AS failed,
          count(*) FILTER (WHERE status='gone') AS gone,
          count(*) FILTER (WHERE kind NOT IN ('attachment','sticker') OR status NOT IN ('stored','failed','pending','gone')
            OR (status='stored' AND (sha256 IS NULL OR sha256 !~ '^[0-9a-f]{64}$'
                OR size IS NULL OR size<0 OR size>$2))
            OR (status<>'stored' AND sha256 IS NOT NULL)) AS invalid,
          count(*) FILTER (WHERE kind='attachment' AND NOT EXISTS (
             SELECT 1 FROM ${messages} m WHERE m."messageId"=f."messageId" AND NOT m.redacted
               AND (m.raw->'attachments') @> jsonb_build_array(jsonb_build_object('id',f."sourceId"))
          )) AS stale
        FROM ${files} f`,
        { type: QueryTypes.SELECT, bind: [prefix + '%', MAX_FILE_BYTES] }
    );
    return {
        blobs: count(row.blobs),
        stored: count(row.stored),
        pending: count(row.pending),
        failed: count(row.failed),
        gone: count(row.gone),
        invalidFiles: count(row.invalid),
        staleAttachments: count(row.stale),
    };
}

async function messageCounts(db: Sequelize) {
    const [row] = await db.query<Record<string, unknown>>(
        `SELECT count(*) AS messages,
            count(*) FILTER (WHERE m.redacted AND m.raw IS NOT NULL
              OR NOT m.redacted AND EXISTS(SELECT 1 FROM ${TABLES.historyOptOuts} o WHERE o."discordUserId"=m."authorId")) AS privacy,
            count(*) FILTER (WHERE NOT m.redacted AND (
              m.raw->>'id' IS DISTINCT FROM m."messageId" OR m.raw->>'channel_id' IS DISTINCT FROM m."channelId"
              OR m.raw->'author'->>'id' IS DISTINCT FROM m."authorId"
              OR jsonb_typeof(m.raw->'attachments') IS DISTINCT FROM 'array'
              OR (m.raw ? 'sticker_items' AND jsonb_typeof(m.raw->'sticker_items') IS DISTINCT FROM 'array')
            )) AS invalid
         FROM ${messages} m`,
        { type: QueryTypes.SELECT }
    );
    return {
        messages: count(row.messages),
        privacyConflicts: count(row.privacy),
        invalidMessages: count(row.invalid),
    };
}

async function missingReferences(db: Sequelize) {
    const [row] = await db.query<Record<string, unknown>>(
        `SELECT count(*) FILTER (WHERE f."sourceId" IS NULL) AS missing,
                count(*) FILTER (WHERE f.kind='attachment' AND f.status='stored'
                  AND ref->>'size' IS NOT NULL AND ref->>'size' IS DISTINCT FROM f.size::text) AS changed
         FROM ${messages} m
         CROSS JOIN LATERAL (VALUES ('attachment', m.raw->'attachments'),('sticker',m.raw->'sticker_items')) AS refs(kind,items)
         CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(items)='array' THEN items ELSE '[]'::jsonb END) AS ref
         LEFT JOIN ${files} f ON f.kind=refs.kind AND f."sourceId"=ref->>'id'
              AND (refs.kind='sticker' OR f."messageId"=m."messageId")
         WHERE NOT m.redacted`,
        { type: QueryTypes.SELECT }
    );
    return {
        missingReferences: count(row.missing),
        attachmentSizeConflicts: count(row.changed),
    };
}

export interface FileSizes {
    min: number;
    max: number;
}

export class ArchiveAuditStore {
    constructor(private readonly db: Sequelize) {
        if (db.getDialect() !== 'postgres')
            throw new Error('Archive inspection requires PostgreSQL');
    }

    async counts(prefix: string) {
        return {
            ...(await fileCounts(this.db, prefix)),
            ...(await messageCounts(this.db)),
            ...(await missingReferences(this.db)),
        };
    }

    async sizes(hashes: readonly string[]) {
        if (
            !hashes.length ||
            hashes.length > AUDIT_BATCH ||
            hashes.some((hash) => !SHA256.test(hash))
        )
            throw new Error('Invalid digest batch');
        const rows = await this.db.query<Record<string, unknown>>(
            `SELECT sha256, min(size) AS smallest, max(size) AS largest FROM ${files}
             WHERE sha256=ANY($1) AND status='stored' GROUP BY sha256`,
            { bind: [hashes], type: QueryTypes.SELECT }
        );
        const sizes = new Map<string, FileSizes>();
        for (const row of rows) {
            if (typeof row.sha256 !== 'string' || !hashes.includes(row.sha256))
                throw new Error('Unexpected digest');
            // Invalid or null sizes also appear in the metadata findings.
            sizes.set(row.sha256, {
                min: Number(row.smallest ?? -1),
                max: Number(row.largest ?? -1),
            });
        }
        return sizes;
    }
}
