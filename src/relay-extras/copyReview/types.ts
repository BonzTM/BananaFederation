import { validMessageId } from '../../services/relayAttempt';

export const PAGE_SIZE = 25;
export type Kind = 'channel' | 'thread' | 'history';
export interface Scope {
    kind: Kind;
    discord: string;
    fluxer: string;
    after: string | null;
}

export function argumentsForReview(args: readonly string[]) {
    const [kind, discord, fluxer, ...options] = args;
    if (
        (kind !== 'channel' && kind !== 'thread' && kind !== 'history') ||
        !validMessageId(discord) ||
        !validMessageId(fluxer)
    )
        throw new Error('Expected a scope and two channel IDs');
    const fetchCopies = options[options.length - 1] === '--fetch';
    if (fetchCopies) options.pop();
    if (
        options.length &&
        (options.length !== 2 ||
            options[0] !== '--after' ||
            !validMessageId(options[1]))
    )
        throw new Error('Invalid review options');
    const scope: Scope = { kind, discord, fluxer, after: options[1] ?? null };
    return { scope, fetchCopies };
}

export interface Route {
    guildLink: string;
    binding: string | null;
    discordGuild: string;
    fluxerGuild: string;
    discordHook: string | null;
    fluxerHook: string | null;
}

export type Delivery =
    | 'mapped'
    | 'receipt'
    | 'unknown'
    | 'in_flight'
    | 'pending'
    | 'terminal'
    | 'unmapped'
    | 'conflict';
export interface Evidence {
    sourceId: string;
    destinationId: string | null;
    delivery: Delivery;
    conflictingReceipt?: string;
    evidence?: 'receipt' | 'rejection';
    hook: string | null;
    hash: string | null;
    protected: boolean;
    editedAfterImport: boolean;
    source: unknown;
}

export interface Inventory {
    route: Route;
    entries: Evidence[];
    next: string | null;
}

export type ReadResult =
    | { status: 'found'; message: unknown }
    | {
          status:
              | 'missing'
              | 'unavailable'
              | 'inaccessible'
              | 'throttled'
              | 'invalid'
              | 'failed';
      };

export type ReadCopy = (
    channel: string,
    id: string,
    signal: AbortSignal
) => Promise<ReadResult>;
