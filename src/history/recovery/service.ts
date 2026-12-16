import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Routes, type Client } from 'discord.js';
import type { Sequelize } from 'sequelize';
import { withTimeout } from '../../addons/host';
import { discordArchiveSource } from '../../archive/source';
import type { LinkedGuild } from '../../guild-sync/cycle';
import type { ReadCopy } from '../../relay-extras/copyReview/types';
import { validMessageId } from '../../services/relayAttempt';
import { contentHash } from '../format';
import {
    commitHold,
    inspectHold,
    type Request,
    type Hold,
    type RecoveryScope,
} from './store';

export interface Resolution {
    type: 'history-resolve';
    message: string;
    confirm?: string;
}

interface Active {
    client: Client;
    writable: () => boolean;
    excluded: ReadonlySet<string>;
}

interface Preview {
    request: Request;
    hold: Hold;
    code: string;
    expires: number;
}

type Row = Record<string, unknown>;

async function parentOf(
    active: Active,
    id: string,
    guild: string,
    signal: AbortSignal
) {
    const channel = (await active.client.rest.get(Routes.channel(id), {
        signal,
    })) as Row;
    if (
        channel?.id !== id ||
        channel.guild_id !== guild ||
        (channel.parent_id != null && !validMessageId(channel.parent_id))
    )
        throw new Error('Invalid source channel');
    return channel.parent_id ?? null;
}

async function verifySource(
    active: Active,
    req: Request,
    hold: Hold,
    signal: AbortSignal
) {
    const a = hold.attempt;
    const excluded = (id: string) =>
        id === req.admin || active.excluded.has(id);
    if (excluded(a.channel)) throw new Error('Excluded source');
    const parent = await parentOf(active, a.channel, req.scope.guild, signal);
    if (parent && excluded(parent)) throw new Error('Excluded parent');
    if (hold.kind === 'thread') {
        if (!parent || parent !== hold.parent) throw new Error('Thread moved');
        const category = await parentOf(
            active,
            parent,
            req.scope.guild,
            signal
        );
        if (category && excluded(category))
            throw new Error('Excluded category');
    }
    const raw = (await discordArchiveSource(active.client).message(
        a.channel,
        a.source,
        signal
    )) as Row | null;
    const revision = raw?.edited_timestamp ?? raw?.timestamp;
    if (
        raw?.id !== a.source ||
        raw.channel_id !== a.channel ||
        (raw.guild_id != null && raw.guild_id !== req.scope.guild) ||
        (raw.author as Row | null)?.id !== a.author ||
        raw.webhook_id != null ||
        typeof revision !== 'string' ||
        Date.parse(revision) !== a.revision
    )
        throw new Error('Source changed');
}

async function verifyDestination(
    read: ReadCopy,
    req: Request,
    hold: Hold,
    signal: AbortSignal
) {
    const { outcome, attempt: a } = hold;
    if (!('messageId' in outcome)) throw new Error('No receipt');
    const result = await read(a.target, outcome.messageId, signal);
    const m = result.status === 'found' ? (result.message as Row) : null;
    if (
        m?.id !== outcome.messageId ||
        m.channel_id !== a.target ||
        m.webhook_id !== a.hook ||
        (m.guild_id != null && m.guild_id !== req.link.fluxerGuildId) ||
        typeof m.content !== 'string' ||
        m.content.length > 16000 ||
        contentHash(m.content) !== outcome.hash
    )
        throw new Error('Destination changed');
}

function previewText({ hold, code }: Preview) {
    const { attempt: a, outcome } = hold;
    const action =
        'messageId' in outcome
            ? `Record verified Fluxer receipt ${outcome.messageId}`
            : `Release the reservation after HTTP ${outcome.rejection} rejection`;
    return `${action} for Discord message ${a.source} (channel ${a.channel} to target ${a.target}). No post or restart. Confirm within two minutes with \`sync history resolve ${a.source} confirm ${code}\`.`;
}

const REFUSED =
    'History recovery unavailable. Check scope, permissions, delivery evidence and current routes. Obtain a fresh preview before retrying.';

// One live grant and one outstanding preview per process. Restart, shutdown
// and every confirmation invalidate the preview.
export class HistoryRecovery {
    private active?: Active;
    private preview?: Preview;
    private busy = false;

    constructor(
        private readonly db: Sequelize,
        private readonly scope: RecoveryScope,
        private readonly reader: () => ReadCopy,
        private readonly now: () => number
    ) {}

    attach(active: Active) {
        this.active = active;
        this.preview = undefined;
        return () => {
            if (this.active === active) {
                this.active = undefined;
                this.preview = undefined;
            }
        };
    }

    async run(
        command: Resolution,
        link: LinkedGuild,
        admin: string,
        operator: string
    ) {
        const active = this.active;
        if (
            this.busy ||
            !active ||
            !active.writable() ||
            this.scope.operator !== operator ||
            this.scope.guild !== link.discordGuildId ||
            !validMessageId(command.message)
        )
            return REFUSED;
        this.busy = true;
        try {
            const req = {
                scope: this.scope,
                link: {
                    id: link.id,
                    discordGuildId: link.discordGuildId,
                    fluxerGuildId: link.fluxerGuildId,
                },
                admin,
                message: command.message,
            };
            return await this.review(active, req, command.confirm);
        } catch {
            // Never echo provider errors, SQL, author IDs or hashes to Discord.
            return 'Recovery could not be verified. Check the hold and audit before another attempt.';
        } finally {
            this.busy = false;
        }
    }

    private async review(active: Active, req: Request, confirm?: string) {
        const previous = this.preview;
        this.preview = undefined;
        if (
            confirm !== undefined &&
            (!previous ||
                previous.code !== confirm ||
                !isDeepStrictEqual(req, previous.request) ||
                previous.expires <= this.now())
        )
            return REFUSED;
        const hold = await inspectHold(this.db, req);
        if (confirm !== undefined && !isDeepStrictEqual(hold, previous?.hold))
            return REFUSED;
        await this.verify(active, req, hold);
        if (this.active !== active || !active.writable()) return REFUSED;
        if (confirm === undefined) return this.prepare(req, hold);
        if (!previous) return REFUSED;
        await commitHold(
            this.db,
            req,
            hold,
            () =>
                this.active === active &&
                active.writable() &&
                this.now() < previous.expires
        );
        return {
            alone: true,
            note: 'History resolution recorded. The job remains stopped. Review other failures before using `sync history retry`.',
        };
    }

    private async verify(active: Active, req: Request, hold: Hold) {
        const signal = AbortSignal.timeout(20_000);
        await withTimeout(
            verifySource(active, req, hold, signal),
            10000,
            'History source'
        );
        if ('messageId' in hold.outcome)
            await verifyDestination(this.reader(), req, hold, signal);
        signal.throwIfAborted();
    }

    private prepare(request: Request, hold: Hold) {
        this.preview = {
            request,
            hold,
            code: randomUUID(),
            expires: this.now() + 120_000,
        };
        return { alone: true, note: previewText(this.preview) };
    }
}
