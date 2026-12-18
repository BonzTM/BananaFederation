import { z } from 'zod';
import { storageProblem } from './layout';
import type { FluxerDb } from './pool';

export const OWNERSHIP_BATCH = 500;
const id = z.string().regex(/^\d{1,19}$/);
export const ownershipCopy = z.object({ messageId: id, channelId: id });
export type OwnershipCopy = z.infer<typeof ownershipCopy>;
const result = z.object({
    message_id: id,
    outcome: z.enum(['given', 'eligible', 'already']),
});
export type OwnershipResult = z.infer<typeof result>;

export class OwnershipPaused extends Error {}
export class OwnershipLockTimeout extends OwnershipPaused {}
export class OwnershipNonMember extends Error {}

export async function ownershipCapability(db: Pick<FluxerDb, 'rows'>) {
    const problem = await storageProblem(db);
    if (problem) return { problem, messages: false, threads: false };
    const rows = await db.rows(
        `SELECT has_function_privilege(
        to_regprocedure('bananafederation.give_messages_to_member(text,text,text[],text[],boolean)'), 'EXECUTE') AS available,
        has_function_privilege(to_regprocedure('bananafederation.give_threads_to_member(text,text,text[],boolean)'), 'EXECUTE') AS threads`,
        []
    );
    const [caps] = z
        .tuple([
            z.object({
                available: z.boolean().nullable(),
                threads: z.boolean().nullish(),
            }),
        ])
        .parse(rows);
    const messages = caps.available === true;
    const threads =
        messages &&
        caps.threads === true &&
        !(await storageProblem(db, true, true));
    const missing = messages
        ? 'give_threads_to_member'
        : 'give_messages_to_member';
    return {
        messages,
        threads,
        problem: threads
            ? null
            : `${missing} unavailable or incompatible. Re-run deploy/fluxer-bridge.sql with -v message_ownership=on.`,
    };
}

function remoteError(error: unknown): never {
    const cause = (error as { parent?: unknown })?.parent ?? error;
    const parsed = z
        .object({ code: z.string(), message: z.string().optional() })
        .safeParse(cause);
    if (parsed.success) {
        const { code, message } = parsed.data;
        if (code === '55P03') throw new OwnershipLockTimeout();
        // Earlier v2 installations used the generic exception code for all invalid targets.
        if (
            code === 'BF001' ||
            (code === 'P0001' && message === 'Invalid ownership target')
        )
            throw new OwnershipNonMember();
    }
    throw error;
}

export class FluxerOwnershipWriter {
    constructor(
        private readonly db: Pick<FluxerDb, 'rows'>,
        private readonly guard: () => Promise<void>
    ) {}
    async giveThreadsToMember(
        guild: string,
        user: string,
        threads: readonly string[],
        apply: boolean,
        current?: () => Promise<boolean>
    ) {
        id.parse(guild);
        id.parse(user);
        const batch = z.array(id).max(OWNERSHIP_BATCH).parse(threads);
        const pending = new Set(batch);
        if (pending.size !== batch.length)
            throw new Error('Duplicate thread candidate');
        await this.check(current, true);
        const rows = await this.db
            .rows(
                'SELECT * FROM bananafederation.give_threads_to_member($1,$2,$3::text[],$4)',
                [guild, user, batch, apply]
            )
            .catch(remoteError);
        const results = z
            .array(z.object({ thread_id: id, outcome: result.shape.outcome }))
            .max(batch.length)
            .parse(rows);
        for (const row of results) {
            if (
                !pending.delete(row.thread_id) ||
                row.outcome === (apply ? 'eligible' : 'given')
            )
                throw new Error('Unexpected thread response');
        }
        return results;
    }
    private async check(
        current: (() => Promise<boolean>) | undefined,
        threads: boolean
    ) {
        const problem = await storageProblem(this.db, true, threads);
        if (problem) throw new Error(problem);
        await this.guard();
        if (current && !(await current())) throw new OwnershipPaused();
    }
    async giveToMember(
        guild: string,
        user: string,
        copies: readonly OwnershipCopy[],
        apply: boolean,
        current?: () => Promise<boolean>
    ) {
        id.parse(guild);
        id.parse(user);
        const batch = z.array(ownershipCopy).max(OWNERSHIP_BATCH).parse(copies);
        const pending = new Set(batch.map((c) => c.messageId));
        if (pending.size !== batch.length)
            throw new Error('Duplicate ownership candidate');
        await this.check(current, false);
        const rows = await this.db
            .rows(
                'SELECT * FROM bananafederation.give_messages_to_member($1,$2,$3::text[],$4::text[],$5)',
                [
                    guild,
                    user,
                    batch.map((c) => c.channelId),
                    batch.map((c) => c.messageId),
                    apply,
                ]
            )
            .catch(remoteError);
        const results = z.array(result).max(batch.length).parse(rows);
        for (const row of results) {
            if (
                !pending.delete(row.message_id) ||
                row.outcome === (apply ? 'eligible' : 'given')
            )
                throw new Error('Unexpected ownership response');
        }
        return results;
    }
}
