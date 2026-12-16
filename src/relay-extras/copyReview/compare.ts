import { contentHash } from '../../history/format';
import { fluxerFilename } from '../../services/fluxerFiles';
import { validMessageId } from '../../services/relayAttempt';
import type { Evidence, Route, Scope } from './types';

type Json = Record<string, unknown>;
const record = (v: unknown): v is Json =>
    !!v && typeof v === 'object' && !Array.isArray(v);
interface FileMeta {
    filename: string;
    size: number;
}

function files(list: unknown, max: number): FileMeta[] | null {
    if (!Array.isArray(list) || list.length > max) return null;
    const result: FileMeta[] = [];
    for (const f of list) {
        if (
            !record(f) ||
            typeof f.filename !== 'string' ||
            !f.filename ||
            f.filename.length > 4096 ||
            typeof f.size !== 'number' ||
            !Number.isSafeInteger(f.size) ||
            f.size < 0
        )
            return null;
        result.push({ filename: f.filename, size: f.size });
    }
    return result;
}

export function archived(s: Scope, route: Route, e: Evidence) {
    if (e.protected) return { state: 'protected' } as const;
    const m = e.source;
    if (m === null) return { state: 'absent' } as const;
    if (
        !record(m) ||
        m.id !== e.sourceId ||
        m.channel !== s.discord ||
        m.authorMatches !== true ||
        (m.webhook !== null && !validMessageId(m.webhook))
    )
        return { state: 'invalid' } as const;
    if (m.webhook !== null && m.webhook === route.discordHook)
        return { state: 'reverse' } as const;
    if (m.metadata === true) return { state: 'recorded' } as const;
    if (
        typeof m.content !== 'string' ||
        typeof m.complex !== 'boolean' ||
        typeof m.stickers !== 'boolean'
    )
        return { state: 'invalid' } as const;
    const attachments = files(m.attachments, 10);
    if (!attachments) return { state: 'invalid' } as const;
    const transformed =
        m.complex ||
        m.stickers ||
        (m.type !== 0 && m.type !== 19) ||
        /@|<#\d+>|<a?:[^>\s]+:\d+>/.test(m.content);
    return {
        state: 'available',
        content: m.content,
        attachments,
        transformed,
        extra: m.stickers || m.complex,
    } as const;
}

type Source = ReturnType<typeof archived>;
type Available = Extract<Source, { state: 'available' }>;

// Compare a multiset, including repeated filenames. No attachment URL is fetched.
function compareFiles(source: Available, target: FileMeta[]) {
    const remaining = [...target];
    for (const file of source.attachments) {
        const name = fluxerFilename(file.filename);
        const i = remaining.findIndex(
            (t) => t.filename === name && t.size === file.size
        );
        if (i < 0)
            return target.length < source.attachments.length
                ? 'fewer'
                : 'different';
        remaining.splice(i, 1);
    }
    if (remaining.length) return source.extra ? 'transformed' : 'extra';
    return 'metadataMatch';
}

function compareText(
    e: Evidence,
    s: Scope,
    source: Source,
    content: string,
    fileState: string
) {
    // History hashes describe the rendered import, including its date note.
    if (s.kind === 'history') {
        if (!e.hash) return 'noHash';
        return e.hash === contentHash(content)
            ? 'renderMatch'
            : 'renderDiffers';
    }
    if (source.state !== 'available') return 'noSource';
    if (source.transformed || fileState !== 'metadataMatch')
        return 'inconclusive';
    return contentHash(source.content) === contentHash(content)
        ? 'plainMatch'
        : 'plainDiffers';
}

export function compare(
    s: Scope,
    route: Route,
    e: Evidence,
    source: Source,
    raw: unknown
) {
    if (
        !record(raw) ||
        raw.id !== e.destinationId ||
        raw.channel_id !== s.fluxer ||
        (raw.guild_id != null && raw.guild_id !== route.fluxerGuild)
    )
        return { status: 'invalid' } as const;
    if (!e.hook || raw.webhook_id !== e.hook)
        return { status: 'wrongWebhook' } as const;
    const attachments = files(raw.attachments ?? [], 100);
    if (
        !attachments ||
        typeof raw.content !== 'string' ||
        raw.content.length > 16000
    )
        return { status: 'invalid' } as const;
    const fileState =
        source.state === 'available'
            ? compareFiles(source, attachments)
            : 'noSource';
    const text = compareText(e, s, source, raw.content, fileState);
    return { status: 'found', text, files: fileState } as const;
}
