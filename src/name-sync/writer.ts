import { snowflake, bucketOf, messageRowKey } from '../fluxer-db/keys';
import type { FluxerDb } from '../fluxer-db/pool';
import type { CopyRef } from './store';
import { chunks } from './names';

/** Keys sent per call; bananafederation.set_webhook_names refuses more. */
export const NAME_BATCH = 500;
/** Channels sent per call; bananafederation.lower_created_buckets refuses more. */
export const BUCKET_BATCH = 1_000;

/**
 * Sets webhook_name on Fluxer copies through the bananafederation.set_webhook_names
 * function (deploy/fluxer-bridge.sql). The role it connects with can run
 * the scoped functions in deploy/fluxer-bridge.sql.
 */
export class FluxerNameWriter {
    constructor(
        private readonly db: Pick<FluxerDb, 'rows'>,
        private readonly guard?: () => Promise<void>
    ) {}

    /** Checks the function exists and the role may run it. */
    async check(): Promise<void> {
        await this.setBatch([], 'check', []);
        await this.giveWebhookThreads('1', '1', { threads: [], hooks: [] });
        countOf(
            await this.db.rows<{ changed: unknown }>(
                'SELECT bananafederation.lower_created_buckets($1::jsonb) AS changed',
                ['[]']
            )
        );
    }

    /**
     * Gives mapped threads owned by a link webhook to `ownerId`, the bot
     * (bananafederation.give_webhook_threads). Guild-sync's forum posts are made
     * through a webhook, so otherwise every copy shows the OP tag. Returns
     * how many threads changed.
     */
    async giveWebhookThreads(
        ownerId: string,
        guildId: string,
        scope: { threads: string[]; hooks: string[] }
    ): Promise<number> {
        if (scope.threads.length > 5000 || scope.hooks.length > 1000)
            throw new Error('Thread scope exceeds limit');
        for (const id of [ownerId, guildId, ...scope.threads, ...scope.hooks])
            snowflake(id);
        await this.guard?.();
        const rows = await this.db.rows<{ changed: unknown }>(
            'SELECT bananafederation.give_webhook_threads($1,$2,$3::text[],$4::text[]) AS changed',
            [ownerId, guildId, scope.threads, scope.hooks]
        );
        return countOf(rows);
    }

    /**
     * Keeps each channel's search lower bound at or below its oldest moved
     * copy (bananafederation.lower_created_buckets). Fluxer resets the bound on every
     * new message, and its search rebuild never reads below it. Takes
     * channel ID → oldest message ID. Returns how many channels changed.
     */
    async lowerBuckets(oldest: ReadonlyMap<string, string>): Promise<number> {
        const entries = [...oldest].map(([channel, message]) => ({
            channel_id: channel,
            bucket: bucketOf(message),
        }));
        let changed = 0;
        for (const batch of chunks(entries, BUCKET_BATCH)) {
            await this.guard?.();
            const rows = await this.db.rows<{ changed: unknown }>(
                'SELECT bananafederation.lower_created_buckets($1::jsonb) AS changed',
                [JSON.stringify(batch)]
            );
            changed += countOf(rows);
        }
        return changed;
    }

    /** Renames the copies. Returns how many rows changed. */
    async rename(copies: readonly CopyRef[], name: string): Promise<number> {
        const known = copies.filter((c) => c.webhookId !== null);
        let changed = 0;
        for (const batch of chunks(known, NAME_BATCH)) {
            const keys = batch.map((c) =>
                messageRowKey(c.channelId, c.messageId)
            );
            changed += await this.setBatch(
                keys,
                name,
                batch.map((c) => c.webhookId)
            );
        }
        return changed;
    }

    private async setBatch(
        keys: readonly string[],
        name: string,
        hooks: (string | null)[]
    ) {
        await this.guard?.();
        const rows = await this.db.rows<{ changed: unknown }>(
            'SELECT bananafederation.set_webhook_names($1::text[], $2, $3::text[]) AS changed',
            [keys, name, hooks]
        );
        return countOf(rows);
    }
}

/** The count a bridge function returns. */
function countOf(rows: readonly { changed: unknown }[]): number {
    const changed = rows[0]?.changed;
    if (
        typeof changed !== 'number' ||
        !Number.isSafeInteger(changed) ||
        changed < 0
    ) {
        throw new Error('The bridge function returned no count');
    }
    return changed;
}
