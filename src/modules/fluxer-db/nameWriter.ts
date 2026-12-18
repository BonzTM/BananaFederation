import { getSystemErrorMap } from 'node:util';
import { storageProblem } from './layout';
import type { ModuleLogger } from '../../core/modules/isolation';
import { FluxerKeyError, snowflake, bucketOf, messageRowKey } from './keys';
import type { FluxerDb } from './pool';
import { chunks } from '../../core/util/chunks';

const networkCodes = new Set(
    Array.from(getSystemErrorMap().values(), ([name]) => name)
);
networkCodes.add('ENOTFOUND');

/** Only log SQLSTATE or known system codes, never driver text or connection details. */
function failureCode(error: unknown): string {
    if (!error || typeof error !== 'object') return '';
    const { parent, original, cause } = error as Record<string, unknown>;
    for (const source of [parent, original, cause, error]) {
        if (!source || typeof source !== 'object' || !('code' in source))
            continue;
        const code = source.code;
        if (
            typeof code === 'string' &&
            (/^[0-9A-Z]{5}$/.test(code) || networkCodes.has(code))
        )
            return ` (${code})`;
    }
    return '';
}

/** One Fluxer copy of a Discord member's message. */
export interface CopyRef {
    readonly channelId: string;
    readonly messageId: string;
    /** The webhook that posted it, when BananaFederation knows it. */
    readonly webhookId: string | null;
    readonly webhookToken: string | null;
}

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

    private readonly authorized = new Map<string, string>();
    private readonly warned = new Set<string>();

    /** Only positive checks are cached. The database enforces scope on every write. */
    async allows(
        guild: string,
        bot: string | undefined,
        logger: ModuleLogger,
        linkId?: string
    ): Promise<boolean> {
        if (!bot) return false;
        if (this.authorized.get(guild) === bot) return true;
        try {
            snowflake(guild);
        } catch (error) {
            if (!(error instanceof FluxerKeyError)) throw error;
            const key = `link:${linkId ?? guild}`;
            if (!this.warned.has(key)) {
                this.warned.add(key);
                logger.warn(
                    `[name-sync] Skipping link ${linkId ?? '(unknown)'} with invalid Fluxer guild ID.`
                );
            }
            return false;
        }
        snowflake(bot);
        const [scope] = await this.db.rows<{ allowed: unknown }>(
            'SELECT bananafederation.guild_allowed($1, $2) AS allowed',
            [guild, bot]
        );
        if (scope?.allowed === true) {
            this.authorized.set(guild, bot);
            return true;
        }
        if (!this.warned.has(guild)) {
            this.warned.add(guild);
            logger.warn(
                `[name-sync] Skipping Fluxer guild ${guild}. Run deploy/fluxer-bridge.sql with guild_id and bot_id for bot ${bot}.`
            );
        }
        return false;
    }

    private ready = false;
    private readonly problems = new Set<string>();

    /** Check each pass, including before the first empty write probes. */
    async check(logger: ModuleLogger, ownership = true): Promise<boolean> {
        let problem;
        try {
            problem = await storageProblem(this.db, ownership);
            if (!problem && !this.ready) await this.probe();
        } catch (error) {
            problem = `Fluxer database check failed${failureCode(error)}. Check connectivity and permissions. Retrying next cycle.`;
        }
        if (problem) {
            this.ready = false;
            if (!this.problems.has(problem)) {
                logger.error(`[name-sync] ${problem}`);
                this.problems.add(problem);
            }
            return false;
        }
        if (!this.ready)
            logger.info('[name-sync] Fluxer storage check passed.');
        this.problems.clear();
        this.ready = true;
        return true;
    }

    private async probe(): Promise<void> {
        await this.db.rows('SELECT bananafederation.guild_allowed($1, $2)', [
            '1',
            '1',
        ]);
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
