import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import { z } from 'zod';
import { TABLES as T } from '../../core/db/schema';
import { cutoffBefore } from '../../core/util/snowflake';
import { ownershipCopy, OWNERSHIP_BATCH } from '../fluxer-db';
import { AUTHORS_PER_PASS } from './sync';

// Leave time for quick edits. Safe to keep short: the relay sends attachments with the copy, edits
// through the retained webhook, and Fluxer writes only changed columns, so author_id survives.
export const COPY_DELAY_MS = 60_000;
const THREAD_RETRY_MS = 10 * 60_000;
const MEMBER_RECHECK_MS = 24 * 60 * 60_000;
const jobs = T.ownershipJobs;
const current = `JOIN ${T.identityLinks} i USING ("discordUserId","fluxerUserId","linkedAt")
 WHERE j."guildLinkId"=$1 AND NOT EXISTS (SELECT FROM ${T.historyOptOuts} o WHERE o."discordUserId"=j."discordUserId")`;
const jobSchema = z.object({
    discordUserId: z.string().regex(/^\d+$/),
    fluxerUserId: z.string().regex(/^\d+$/),
    stamp: z.string(),
    waiting: z.boolean().optional(),
    previewAfter: z.string().nullable(),
});
export type Job = z.infer<typeof jobSchema>;
export interface Summary {
    eligible: number;
    given: number;
    already: number;
    refused: number;
    outcomes: { id: string; outcome: string }[];
    after: string | null;
    apply: boolean;
    more: boolean;
}

const discordAuthor = `a."authorId"=$2 AND a.raw IS NOT NULL AND a.raw->>'webhook_id' IS NULL`;
const candidates = `
WITH copies(channel,msg,posted) AS (
 SELECT h."fluxerTargetId",h."fluxerMessageId",h."createdAt"
 FROM ${T.historyMessages} h JOIN ${T.historyJobs} j ON j.id=h."jobId"
 WHERE j."guildLinkId"=$1 AND h."discordAuthorId"=$2 AND h."fluxerMessageId" IS NOT NULL
 UNION ALL
 SELECT c."fluxerChannelId",l."fluxerMessageId",l."createdAt"
 FROM message_links l JOIN channel_links c ON c.id=l."channelLinkId" AND c."guildLinkId"=l."guildLinkId"
 JOIN ${T.archiveMessages} a ON a."messageId"=l."discordMessageId"
 WHERE l."guildLinkId"=$1 AND ${discordAuthor}
 UNION ALL
 SELECT t."fluxerThreadId",t."fluxerMessageId",t."createdAt"
 FROM ${T.threadMessages} t JOIN ${T.archiveMessages} a ON a."messageId"=t."discordMessageId"
 WHERE t."guildLinkId"=$1 AND ${discordAuthor}
 UNION ALL
 SELECT m."fluxerId",m."fluxerId",m."createdAt"
 FROM ${T.objectMap} m JOIN ${T.archiveMessages} a ON a."messageId"=m."discordId"
 WHERE m."guildLinkId"=$1 AND m.kind='thread' AND m.state='active'
 AND m."createdBySync" AND m."fluxerId" IS NOT NULL AND ${discordAuthor}
)
SELECT min(channel) AS "channelId",msg AS "messageId" FROM copies
WHERE NOT EXISTS (SELECT FROM ${T.ownershipCopies} l WHERE l."fluxerMessageId"=msg)
 AND NOT EXISTS (SELECT FROM ${T.historyOptOuts} o WHERE o."discordUserId"=$2)
 AND msg::numeric BETWEEN $3::numeric+1 AND $4::numeric
GROUP BY msg HAVING max(posted)<=$5 AND min(channel)=max(channel)
ORDER BY msg::numeric LIMIT $6`;

export class OwnershipStore {
    constructor(private readonly db: Sequelize) {}
    async seed(link: string, user: string | null = null) {
        await this.db.query(
            `INSERT INTO ${jobs} AS j ("guildLinkId","discordUserId","fluxerUserId","linkedAt")
 SELECT $1,"discordUserId","fluxerUserId","linkedAt" FROM ${T.identityLinks}
 WHERE ($2::text IS NULL OR "discordUserId"=$2)
 AND NOT EXISTS (SELECT FROM ${jobs} existing WHERE existing."guildLinkId"=$1
 AND existing."discordUserId"=${T.identityLinks}."discordUserId"
 AND existing."linkedAt"=${T.identityLinks}."linkedAt"
 AND existing."fluxerUserId"=${T.identityLinks}."fluxerUserId")
 ON CONFLICT ("guildLinkId","discordUserId") DO UPDATE SET
 "linkedAt"=excluded."linkedAt","fluxerUserId"=excluded."fluxerUserId",
 status='pending',eligible=0,given=0,already=0,refused=0,failures=0,"notBefore"=NULL,"checkedAt"=NULL,"previewAfter"=NULL
 WHERE (j."linkedAt",j."fluxerUserId") IS DISTINCT FROM (excluded."linkedAt",excluded."fluxerUserId")`,
            { bind: [link, user] }
        );
    }
    async due(link: string) {
        const rows = await this.db.query(
            `SELECT j."discordUserId",j."fluxerUserId",j."linkedAt"::text AS stamp,j."previewAfter", (j.failures=0 AND j."notBefore" IS NOT NULL) AS waiting
 FROM ${jobs} j ${current} AND (j."notBefore" IS NULL OR j."notBefore"<=now())
 ORDER BY j."checkedAt" NULLS FIRST,j."discordUserId" LIMIT $2`,
            { bind: [link, AUTHORS_PER_PASS], type: QueryTypes.SELECT }
        );
        return z.array(jobSchema).max(AUTHORS_PER_PASS).parse(rows);
    }
    async copies(link: string, job: Job, apply: boolean, now: Date) {
        const cutoff = now.getTime() - COPY_DELAY_MS;
        const rows = await this.db.query(candidates, {
            bind: [
                link,
                job.discordUserId,
                apply ? '0' : (job.previewAfter ?? '0'),
                cutoffBefore(cutoff + 1),
                new Date(cutoff),
                OWNERSHIP_BATCH,
            ],
            type: QueryTypes.SELECT,
        });
        return z.array(ownershipCopy).max(OWNERSHIP_BATCH).parse(rows);
    }
    async pendingThreads(link: string, job: Job, exclude: string[]) {
        const rows = await this.db.query(
            `SELECT l."fluxerMessageId" AS id,l."threadOutcome" AS previous
 FROM ${T.ownershipCopies} l
 WHERE l."guildLinkId"=$1 AND l."discordUserId"=$2 AND l."fluxerUserId"=$3
 AND l.outcome IN ('given','already') AND (l."threadOutcome" IS NULL OR l."threadOutcome" IN ('retry1','retry2'))
 AND (l."threadRetryAt" IS NULL OR l."threadRetryAt" <= now())
 AND l."fluxerMessageId" <> ALL($4::text[])
 AND EXISTS (SELECT FROM ${T.objectMap} m WHERE m."guildLinkId"=l."guildLinkId"
 AND m.kind='thread' AND m.state='active' AND m."createdBySync" AND m."fluxerId"=l."fluxerMessageId")
 ORDER BY l."fluxerMessageId" LIMIT $5`,
            {
                bind: [
                    link,
                    job.discordUserId,
                    job.fluxerUserId,
                    exclude,
                    OWNERSHIP_BATCH,
                ],
                type: QueryTypes.SELECT,
            }
        );
        return z
            .array(
                z.object({
                    id: ownershipCopy.shape.messageId,
                    previous: z.enum(['retry1', 'retry2']).nullable(),
                })
            )
            .max(OWNERSHIP_BATCH)
            .parse(rows);
    }

    async recordThreads(
        link: string,
        job: Job,
        results: { id: string; outcome: string }[]
    ) {
        await this.db.query(
            `UPDATE ${T.ownershipCopies} l SET "threadOutcome"=x.outcome,
 "threadRetryAt"=CASE WHEN x.outcome IN ('retry1','retry2') THEN clock_timestamp()+interval '1 millisecond'*$5::double precision END
 FROM jsonb_to_recordset($4::jsonb) x(id text,outcome text)
 WHERE l."guildLinkId"=$1 AND l."discordUserId"=$2 AND l."fluxerUserId"=$3
 AND (l."threadRetryAt" IS NULL OR l."threadRetryAt" <= now())
 AND l."fluxerMessageId"=x.id AND l.outcome IN ('given','already')
 AND (l."threadOutcome" IS NULL OR l."threadOutcome" IN ('retry1','retry2'))`,
            {
                bind: [
                    link,
                    job.discordUserId,
                    job.fluxerUserId,
                    JSON.stringify(results),
                    THREAD_RETRY_MS,
                ],
            }
        );
    }

    async current(link: string, job: Job, transaction?: Transaction) {
        const rows = await this.db.query(
            `SELECT 1 FROM ${jobs} j ${current}
          AND j."discordUserId"=$2 AND j."linkedAt"=$3 AND j."fluxerUserId"=$4
          ${transaction ? 'FOR UPDATE OF j FOR SHARE OF i' : ''}`,
            {
                bind: [link, job.discordUserId, job.stamp, job.fluxerUserId],
                transaction,
                type: QueryTypes.SELECT,
            }
        );
        return rows.length === 1;
    }

    async run(
        link: string,
        job: Job,
        work: (current: () => Promise<boolean>) => Promise<Summary>
    ) {
        const current = () => this.current(link, job);
        if (!(await current())) return null;
        const summary = await work(current);
        return this.db.transaction(async (transaction) => {
            // Retain completed transfers even if the member unlinked or relinked in flight.
            await this.record(link, job, summary, transaction);
            if (!(await this.current(link, job, transaction))) return null;
            await this.finish(link, job, summary, transaction);
            return summary;
        });
    }
    private async record(
        link: string,
        job: Job,
        s: Summary,
        transaction: Transaction
    ) {
        if (s.apply && s.outcomes.length)
            await this.db.query(
                `INSERT INTO ${T.ownershipCopies}
 ("guildLinkId","discordUserId","fluxerUserId","fluxerMessageId",outcome)
 SELECT $1,$2,$3,id,outcome FROM jsonb_to_recordset($4::jsonb) x(id text,outcome text)
 ON CONFLICT ("fluxerMessageId") DO NOTHING`,
                {
                    bind: [
                        link,
                        job.discordUserId,
                        job.fluxerUserId,
                        JSON.stringify(s.outcomes),
                    ],
                    transaction,
                }
            );
    }
    private async finish(
        link: string,
        job: Job,
        s: Summary,
        transaction: Transaction
    ) {
        await this.db.query(
            `UPDATE ${jobs} SET status=$3,eligible=CASE WHEN "previewAfter" IS NULL OR $9 THEN 0 ELSE eligible END+$4,
 given=given+$5,already=already+$6,refused=refused+$7,"previewAfter"=$8,
 "checkedAt"=clock_timestamp(),failures=0,"notBefore"=NULL WHERE "guildLinkId"=$1 AND "discordUserId"=$2`,
            {
                bind: [
                    link,
                    job.discordUserId,
                    s.more ? 'pending' : s.apply ? 'done' : 'previewed',
                    s.eligible,
                    s.given,
                    s.already,
                    s.refused,
                    s.after,
                    s.apply,
                ],
                transaction,
            }
        );
    }
    async waitForMember(link: string, job: Job) {
        await this.db.query(
            `UPDATE ${jobs} SET status='pending', failures=0,"checkedAt"=now(),
            "notBefore"=now()+interval '1 millisecond'*$5::double precision
            WHERE "guildLinkId"=$1 AND "discordUserId"=$2 AND "linkedAt"=$3 AND "fluxerUserId"=$4`,
            {
                bind: [
                    link,
                    job.discordUserId,
                    job.stamp,
                    job.fluxerUserId,
                    MEMBER_RECHECK_MS,
                ],
            }
        );
    }
    async fail(link: string, job: Job) {
        await this.db.query(
            `UPDATE ${jobs} SET failures=failures+1,"checkedAt"=now(),
 "notBefore"=now()+interval '1 minute'*power(2,least(failures,6))
 WHERE "guildLinkId"=$1 AND "discordUserId"=$2 AND "linkedAt"=$3 AND "fluxerUserId"=$4`,
            { bind: [link, job.discordUserId, job.stamp, job.fluxerUserId] }
        );
    }
}
