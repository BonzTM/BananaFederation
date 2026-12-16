import { setTimeout as wait } from 'node:timers/promises';
import { archived, compare } from './compare';
import type { Evidence, Inventory, ReadCopy, Route, Scope } from './types';

interface Run {
    scope: Scope;
    route: Route;
    read?: ReadCopy;
    signal: AbortSignal;
}

function skip(e: Evidence, source: ReturnType<typeof archived>, run: Run) {
    if (
        source.state === 'protected' ||
        source.state === 'reverse' ||
        source.state === 'invalid'
    )
        return 'skipped';
    if (
        !e.destinationId ||
        (e.delivery !== 'mapped' && e.delivery !== 'receipt')
    )
        return 'unresolved';
    if (!e.hook) return 'unverifiedWebhook';
    if (!run.read) return 'inventoryOnly';
    if (source.state === 'recorded') return 'unresolved';
    return null;
}

async function inspect(e: Evidence, run: Run) {
    const { scope, route, signal, read } = run;
    const origin = archived(scope, route, e);
    const entry = {
        discordId: e.sourceId,
        fluxerId: e.destinationId,
        ...(e.conflictingReceipt
            ? { conflictingReceipt: e.conflictingReceipt }
            : {}),
        delivery: e.delivery,
        ...(e.evidence ? { evidence: e.evidence } : {}),
        source: origin.state,
        ...(e.editedAfterImport ? { editedAfterImport: true } : {}),
    };
    const status = skip(e, origin, run);
    if (status || !read || !e.destinationId)
        return { ...entry, status: status ?? 'unresolved' };
    const result = await read(scope.fluxer, e.destinationId, signal);
    if (result.status !== 'found') return { ...entry, status: result.status };
    return { ...entry, ...compare(scope, route, e, origin, result.message) };
}

type Entry = Awaited<ReturnType<typeof inspect>>;

function matched(row: Entry) {
    return (
        !row.editedAfterImport &&
        row.delivery === 'mapped' &&
        row.source === 'available' &&
        row.status === 'found' &&
        'text' in row &&
        (row.text === 'plainMatch' || row.text === 'renderMatch') &&
        row.files === 'metadataMatch'
    );
}

function summarize(entries: Entry[], remote: boolean) {
    const counts = {
        matches: 0,
        differences: 0,
        skipped: 0,
        unresolved: 0,
        inventoryOnly: 0,
    };
    for (const row of entries) {
        if (matched(row)) counts.matches++;
        else if (row.source === 'reverse' || row.source === 'protected')
            counts.skipped++;
        else if (row.status === 'inventoryOnly') counts.inventoryOnly++;
        else if (
            row.status === 'missing' ||
            row.status === 'wrongWebhook' ||
            ('text' in row &&
                (row.text === 'plainDiffers' ||
                    row.text === 'renderDiffers' ||
                    row.files === 'fewer' ||
                    row.files === 'different' ||
                    row.files === 'extra'))
        )
            counts.differences++;
        else counts.unresolved++;
    }
    return {
        counts,
        findings: remote ? entries.length - counts.matches : null,
    };
}

const STOP = new Set([
    'throttled',
    'inaccessible',
    'unavailable',
    'failed',
    'invalid',
]);
const pause = async (signal: AbortSignal) => wait(300, undefined, { signal });

export async function report(
    scope: Scope,
    inventory: Inventory,
    read?: ReadCopy,
    signal = AbortSignal.timeout(90_000),
    delay: (signal: AbortSignal) => Promise<void> = pause
) {
    const entries: Entry[] = [];
    const run = { scope, read, signal, route: inventory.route };
    let complete = true;
    let next = scope.after;
    for (const e of inventory.entries) {
        if (signal.aborted) {
            complete = false;
            break;
        }
        const row = await inspect(e, run);
        entries.push(row);
        if (STOP.has(row.status)) {
            complete = false;
            break;
        }
        next = e.sourceId;
        if (
            read &&
            entries.length < inventory.entries.length &&
            ['found', 'missing', 'wrongWebhook'].includes(row.status)
        ) {
            try {
                await delay(signal);
            } catch (error) {
                if (!signal.aborted) throw error;
                complete = false;
                break;
            }
        }
    }
    return {
        scope,
        mode: read ? 'compare' : 'inventory',
        complete,
        entries,
        ...summarize(entries, !!read),
        next: complete ? inventory.next : next,
    };
}
