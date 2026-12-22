import type { Message as FluxerMessage } from '@fluxerjs/core';
import type { Message, OmitPartialGroupDMChannel } from 'discord.js';
import type { ModuleLogger } from '../../../core/modules/isolation';
import { KeyedQueue } from '../../../core/util/keyedQueue';
import type { Side } from '../types';

/**
 * Keeps live copies and catch-up copies of one channel apart.
 *
 * While the gate is open (from process start until catch-up finishes),
 * each live message waits in a per-channel queue, then relays only if no
 * copy of it exists yet. Catch-up takes the same queue for the whole of a
 * channel. So a live message that arrives while its channel catches up
 * relays after it, and one that catch-up already copied is not copied
 * again. A live message that started before catch-up reached its channel
 * has finished, and recorded its message link, before catch-up reads it.
 *
 * Recurring recovery keeps serialization and copy checks between passes.
 */

/** True when a message was copied already, or waits in the retry queue. */
export type AlreadyCopied = (side: Side, messageId: string) => Promise<boolean>;

function queueKey(side: Side, channelId: string): string {
    return `${side}:${channelId}`;
}

function errorKind(error: unknown): string {
    if (!(error instanceof Error)) return 'Error';
    const pattern = /^[A-Za-z]{1,48}Error$/;
    const kind = error.constructor?.name;
    if (typeof kind === 'string' && pattern.test(kind)) return kind;
    const name = error.name;
    return typeof name === 'string' && pattern.test(name) ? name : 'Error';
}

// SDK messages, stacks and request objects can contain authenticated URLs.
function changeError(error: unknown): string {
    try {
        const kind = errorKind(error);
        if (!error || typeof error !== 'object') return kind;
        let status = 'status' in error ? error.status : undefined;
        if (!Number.isFinite(status) && 'statusCode' in error)
            status = error.statusCode;
        const code = 'code' in error ? error.code : undefined;
        const parts = [kind];
        if (Number.isFinite(status)) parts.push(`status ${status}`);
        if (
            Number.isInteger(code) ||
            (typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code))
        )
            parts.push(`code ${code}`);
        return parts.join(' ');
    } catch {
        // A throwing accessor must not reject the change handler.
        return 'Error';
    }
}

export class RelayGate {
    private readonly queue = new KeyedQueue();
    private open: boolean;

    constructor(
        private readonly alreadyCopied: AlreadyCopied,
        private readonly logger: ModuleLogger,
        open: boolean,
        private readonly recurring = false
    ) {
        this.open = open;
    }

    begin() {
        this.open = true;
    }

    get isOpen(): boolean {
        return this.open;
    }

    /** Ends the current pass. Recurring recovery retains the gate. */
    close(): void {
        this.open = false;
    }

    /** Relays one live message, behind any catch-up of its channel. */
    live(
        side: Side,
        channelId: string,
        messageId: string,
        relay: () => Promise<void>
    ): Promise<void> {
        if (!this.open && !this.recurring)
            return this.queue.run(queueKey(side, channelId), relay);
        return this.queue.run(queueKey(side, channelId), async () => {
            if (await this.isCopied(side, messageId)) return;
            await relay();
        });
    }

    /** Runs `work` with the channel to itself: live messages wait. */
    async exclusive<T>(
        side: Side,
        channelId: string,
        work: () => Promise<T>
    ): Promise<T> {
        const box: { done: boolean; value?: T } = { done: false };
        await this.queue.run(queueKey(side, channelId), async () => {
            box.value = await work();
            box.done = true;
        });
        if (!box.done) throw new Error('Catch-up work did not finish');
        return box.value as T;
    }

    private async isCopied(side: Side, messageId: string): Promise<boolean> {
        try {
            return await this.alreadyCopied(side, messageId);
        } catch (error) {
            const kind = errorKind(error);
            this.logger.warn(
                `[catch-up] Copy check for live ${side} message ${messageId} failed, relaying (${kind})`
            );
            return false;
        }
    }
}

/** The relay a side's live handler uses (the relay's MessageRelay). */
export interface RelaySink<M> {
    relayMessage(message: M): Promise<void>;
}

export interface GatedMessage {
    readonly id: string;
    readonly channelId: string;
}

/**
 * One side's relay, shared by its live handler and catch-up. The live
 * handler binds its relay once per client (src/wiring/discordEvents.ts, src/wiring/fluxerEvents.ts);
 * a restarted Fluxer client binds its new relay in place of the old one.
 */
export class SideRelay<M extends GatedMessage> {
    private sink: RelaySink<M> | null = null;

    constructor(
        private readonly side: Side,
        private readonly gate: RelayGate
    ) {}

    get bound(): boolean {
        return this.sink !== null;
    }

    /** Binds the live relay and returns the live handler's relay call. */
    bind(sink: RelaySink<M>): (message: M) => Promise<void> {
        this.sink = sink;
        return (message) =>
            this.gate.live(this.side, message.channelId, message.id, () =>
                sink.relayMessage(message)
            );
    }

    /** A gateway edit or delete must see the result of an earlier create. */
    change(channelId: string, work: () => Promise<void>): Promise<void> {
        return this.gate.exclusive(this.side, channelId, work);
    }

    /** Relays a caught-up message through the bound live relay. */
    async relay(message: M): Promise<void> {
        if (this.sink === null) {
            throw new Error(`No ${this.side} relay is bound for catch-up`);
        }
        await this.sink.relayMessage(message);
    }
}

export type DiscordRelayMessage = OmitPartialGroupDMChannel<Message<boolean>>;

/** What src/wiring/discordEvents.ts and src/wiring/fluxerEvents.ts take from catch-up. */
export interface CatchUpHooks {
    readonly discord: SideRelay<DiscordRelayMessage>;
    readonly fluxer: SideRelay<FluxerMessage>;
}

export function createCatchUpHooks(gate: RelayGate): CatchUpHooks {
    return {
        discord: new SideRelay<DiscordRelayMessage>('discord', gate),
        fluxer: new SideRelay<FluxerMessage>('fluxer', gate),
    };
}

export async function orderedChange(
    relay: Pick<SideRelay<GatedMessage>, 'change'> | undefined,
    channelId: string,
    { side, change }: { side: Side; change: 'edit' | 'delete' | 'bulk delete' },
    logger: ModuleLogger,
    work: (receivedAt: number) => Promise<void>
) {
    // Time spent behind a scan must not age an uncached edit out of its window.
    const receivedAt = Date.now();
    try {
        if (relay) await relay.change(channelId, () => work(receivedAt));
        else await work(receivedAt);
    } catch (error) {
        logger.error(
            `[relay] Could not apply a ${side} ${change} in channel ${channelId} (${changeError(error)})`
        );
    }
}
