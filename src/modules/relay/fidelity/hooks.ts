import type { FidelityService } from './service';
import {
    discordFacts,
    fluxerFacts,
    type DiscordSource,
    type FluxerSource,
} from './sources';
import type { FidelityView, SourceFacts } from './types';
import { NO_FIDELITY, NO_PINGS, plainView } from './view';

/**
 * Live and copied messages share one reference per bridge. Relay extras
 * supply the service while running. Missing services and failed lookups
 * keep the relay's plain formatting and explicit ping rules.
 */
export interface FidelityRef {
    current: FidelityService | null;
}

export type { FidelityView } from './types';
export { NO_FIDELITY } from './view';

const NO_NATIVE_REPLY = Symbol('fidelity: no native reply');

/**
 * A view of a message whose copy keeps the relay's reply quote. History
 * copies use it: their webhook replaces allowed_mentions with
 * `{ parse: [] }` (src/modules/history/quietWebhook.ts), which leaves Fluxer's
 * `replied_user` on, so a native reply could ping.
 */
export function withoutNativeReply<M extends object>(message: M): M {
    return Object.create(message, {
        [NO_NATIVE_REPLY]: { value: true },
    }) as M;
}

async function viewFor<M extends object>(
    fidelityRef: Readonly<FidelityRef>,
    message: M,
    facts: (message: M) => SourceFacts
): Promise<FidelityView> {
    const service = fidelityRef.current;
    if (!service) return NO_FIDELITY;
    let read: SourceFacts;
    try {
        read = facts(message);
    } catch (error) {
        service.warn(error);
        return NO_FIDELITY;
    }
    const quoted = NO_NATIVE_REPLY in message;
    return service.prepare(quoted ? { ...read, reply: null } : read);
}

/**
 * Fidelity for a Discord message copied to Fluxer. Without it, the copy
 * may still ping everyone when the Discord message did: Discord sets
 * `mention_everyone` only when the author may mention everyone. Like the
 * thread relay (RelayPayloads.toFluxerPayload), nothing else pings.
 */
export async function discordFidelity(
    fidelityRef: Readonly<FidelityRef>,
    message: DiscordSource
): Promise<FidelityView> {
    const view = await viewFor(fidelityRef, message, discordFacts);
    if (view !== NO_FIDELITY) return view;
    const everyone = message.mentions?.everyone === true;
    return plainView({ ...NO_PINGS, everyone });
}

/**
 * Fidelity for a Fluxer message copied to Discord. Without it, the relay
 * breaks every `@` in the text, and the copy pings no one.
 */
export async function fluxerFidelity(
    fidelityRef: Readonly<FidelityRef>,
    message: FluxerSource
): Promise<FidelityView> {
    const view = await viewFor(fidelityRef, message, fluxerFacts);
    return view === NO_FIDELITY ? plainView(NO_PINGS) : view;
}
