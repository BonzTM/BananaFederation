import type { Client as FluxerClient } from '@fluxerjs/core';

/** How often the Fluxer client is checked as a safety net. */
export const FLUXER_WATCH_MS = 15_000;
/** How often it is checked when assignments cannot be observed. */
export const FLUXER_FALLBACK_WATCH_MS = 1_000;

type ClientRef = { readonly current: FluxerClient | null };

/** Callbacks run when the relay assigns `current`, per observed ref. */
const refWatchers = new WeakMap<object, Set<() => void>>();

function notify(watchers: ReadonlySet<() => void>): void {
    for (const watcher of [...watchers]) {
        // The relay assigns the ref inside its restart code; nothing the
        // add-ons do there may throw into it.
        try {
            watcher();
        } catch {
            // The safety poll retries the attach.
        }
    }
}

/** Replaces the data property `current` with an accessor that notifies. */
function makeObservable(ref: object): Set<() => void> | null {
    const own = Object.getOwnPropertyDescriptor(ref, 'current');
    if (!own || !own.configurable || !own.writable) return null;
    const watchers = new Set<() => void>();
    let value: unknown = own.value;
    Object.defineProperty(ref, 'current', {
        configurable: true,
        enumerable: own.enumerable,
        get: () => value,
        set: (next: unknown) => {
            value = next;
            notify(watchers);
        },
    });
    refWatchers.set(ref, watchers);
    return watchers;
}

/**
 * Calls `onChange` right after each assignment to `ref.current`. Reads and
 * writes behave as before for the relay. Returns a function that stops it,
 * or null when the property cannot be observed.
 */
export function observeClientRef(
    ref: ClientRef,
    onChange: () => void
): (() => void) | null {
    const watchers = refWatchers.get(ref) ?? makeObservable(ref);
    if (!watchers) return null;
    watchers.add(onChange);
    return () => {
        watchers.delete(onChange);
    };
}

/**
 * The relay replaces the Fluxer client when it restarts the connection, and
 * listeners do not move with it. This re-attaches them to the new client
 * as soon as the relay assigns it to the ref, with a slow poll as a safety
 * net (a fast one when the ref cannot be observed). Returns a function
 * that stops watching and detaches.
 */
export function followFluxerClient(
    ref: ClientRef,
    attach: (client: FluxerClient) => () => void
): () => void {
    let attached: FluxerClient | null = null;
    let detach: (() => void) | null = null;
    const check = () => {
        const next = ref.current;
        if (next === attached) return;
        detach?.();
        detach = null;
        attached = null;
        // Set only after a successful attach, so a failed one is retried.
        if (next) detach = attach(next);
        attached = next;
    };
    check();
    const unobserve = observeClientRef(ref, check);
    const every = unobserve ? FLUXER_WATCH_MS : FLUXER_FALLBACK_WATCH_MS;
    const timer = setInterval(check, every);
    return () => {
        clearInterval(timer);
        unobserve?.();
        detach?.();
        detach = null;
    };
}
