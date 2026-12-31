import type { AfkConfig } from '../../core/config/modules';
import type { ModuleLogger } from '../../core/modules/isolation';
import { dueMembers, isDue, type VoiceMember } from './rule';
import type { VoiceTracker } from './tracker';

/** Members handled per pass at most. The rest wait for the next pass. */
export const MAX_MOVES_PER_PASS = 5;
/** This many refused moves in a row pause the mover for everyone. */
export const MAX_REFUSALS_IN_A_ROW = 3;
export const FIRST_PAUSE_MS = 60_000;
export const MAX_PAUSE_MS = 60 * 60_000;

export type AfkMode = 'read-only' | 'dry-run' | 'apply';
export type MoveOutcome = 'moved' | 'dry_run' | 'failed';

export interface AfkTarget {
    readonly guildId: string;
    /** Fluxer's own AFK channel setting; null when it is off. */
    readonly builtInAfkChannelId: string | null;
}

export interface AfkPorts {
    /** The checked AFK channel; null while Fluxer cannot be asked. */
    target(): Promise<AfkTarget | null>;
    /** What the community's link allows now. */
    mode(guildId: string): Promise<AfkMode>;
    /** False for bots and for channels other than ordinary voice. */
    movable(member: VoiceMember): Promise<boolean>;
    move(guildId: string, userId: string): Promise<void>;
    count(outcome: MoveOutcome): void;
}

export interface AfkMoverDeps {
    readonly settings: AfkConfig;
    readonly tracker: VoiceTracker;
    readonly ports: AfkPorts;
    readonly logger: ModuleLogger;
    readonly now: () => number;
}

export type FailureKind = 'absent' | 'refused' | 'unavailable';

function field(error: unknown, name: string): unknown {
    return typeof error === 'object' && error !== null
        ? Reflect.get(error, name)
        : undefined;
}

/**
 * What a failed move says. Fluxer answers 403 both when the bot lacks a
 * permission and when it cannot place this one member, so a refusal counts
 * against the member first.
 */
export function failureKind(error: unknown): FailureKind {
    if (field(error, 'code') === 'USER_NOT_IN_VOICE') return 'absent';
    const status = field(error, 'statusCode');
    if (typeof status !== 'number' || status === 429 || status >= 500)
        return 'unavailable';
    return 'refused';
}

/** The code and status only: a response body can hold personal data. */
export function describeFailure(error: unknown): string {
    const code = field(error, 'code');
    const status = field(error, 'statusCode');
    if (typeof status === 'number') return `${String(code)}, HTTP ${status}`;
    return error instanceof Error ? error.message : 'unknown error';
}

function retryAfterMs(error: unknown): number {
    const seconds = field(error, 'retryAfter');
    return typeof seconds === 'number' && seconds > 0 ? seconds * 1000 : 0;
}

/** Moves idle members to the AFK channel, a few per pass. */
export class AfkMover {
    private refusals = 0;
    /** Pauses in a row, for failed checks and failed moves apart. */
    private checkPauses = 0;
    private movePauses = 0;
    private pausedUntil = 0;
    private stopped = false;
    private warnedChannelId: string | null = null;

    constructor(private readonly deps: AfkMoverDeps) {}

    /** Ends the running pass before its next member. */
    stop(): void {
        this.stopped = true;
    }

    /** One pass. Returns true when more members are due. */
    async pass(): Promise<boolean> {
        const { tracker } = this.deps;
        tracker.prune();
        this.reportUnreadable();
        if (!this.canRun()) return false;
        try {
            const more = await this.moveDue();
            this.checkPauses = 0;
            return more;
        } catch (error) {
            this.pause(
                `Check failed (${describeFailure(error)})`,
                this.checkPauses++,
                error
            );
            return false;
        }
    }

    private canRun(): boolean {
        return (
            !this.stopped &&
            this.deps.tracker.ready &&
            this.deps.now() >= this.pausedUntil
        );
    }

    private async moveDue(): Promise<boolean> {
        const { ports, settings, tracker, now } = this.deps;
        const target = await ports.target();
        if (!target) return false;
        this.warnBuiltIn(target.builtInAfkChannelId);
        const due = dueMembers(
            tracker.members(target.guildId),
            target.guildId,
            settings,
            now()
        );
        for (const member of due.slice(0, MAX_MOVES_PER_PASS)) {
            const mode = await ports.mode(target.guildId);
            if (mode === 'read-only' || !this.canRun()) return false;
            await this.handle(member, mode);
        }
        return due.length > MAX_MOVES_PER_PASS && this.canRun();
    }

    private async handle(
        { guildId, userId }: VoiceMember,
        mode: 'dry-run' | 'apply'
    ): Promise<void> {
        const { ports, tracker, logger } = this.deps;
        const member = this.stillDue(guildId, userId);
        if (!member) return;
        if (!(await ports.movable(member))) {
            tracker.restart(guildId, userId);
            return;
        }
        // The member may have come back during the lookups.
        if (!this.canRun() || !this.stillDue(guildId, userId)) return;
        if (mode === 'dry-run') {
            tracker.restart(guildId, userId);
            ports.count('dry_run');
            logger.info(`[afk-mover] Dry run: would move member ${userId}`);
            return;
        }
        await this.move(guildId, userId);
    }

    private stillDue(guildId: string, userId: string): VoiceMember | null {
        const { tracker, settings, now } = this.deps;
        const member = tracker.get(guildId, userId);
        return member && isDue(member, settings, now()) ? member : null;
    }

    private async move(guildId: string, userId: string): Promise<void> {
        const { ports, tracker, logger } = this.deps;
        try {
            await ports.move(guildId, userId);
        } catch (error) {
            if (!this.stopped) this.failed(guildId, userId, error);
            return;
        }
        // Fluxer's own update follows. Until then, do not move them twice.
        tracker.restart(guildId, userId);
        this.refusals = 0;
        this.movePauses = 0;
        ports.count('moved');
        logger.info(`[afk-mover] Moved member ${userId} to the AFK channel`);
    }

    /** The member waits a full timeout again, so nothing retries at once. */
    private failed(guildId: string, userId: string, error: unknown): void {
        const { ports, tracker, logger } = this.deps;
        const kind = failureKind(error);
        if (kind === 'absent') {
            tracker.forget(guildId, userId);
            return;
        }
        ports.count('failed');
        tracker.restart(guildId, userId);
        const reason = describeFailure(error);
        logger.warn(`[afk-mover] Member ${userId} not moved: ${reason}`);
        if (kind === 'unavailable') {
            this.pause(
                'Fluxer did not accept a move',
                this.movePauses++,
                error
            );
            return;
        }
        this.refusals++;
        if (this.refusals >= MAX_REFUSALS_IN_A_ROW)
            this.pause(
                `Fluxer refused ${this.refusals} moves in a row. Check Move Members, and View Channel and Connect in the AFK channel`,
                this.movePauses++
            );
    }

    private pause(reason: string, earlier: number, error?: unknown): void {
        const wait = Math.max(
            Math.min(FIRST_PAUSE_MS * 2 ** earlier, MAX_PAUSE_MS),
            retryAfterMs(error)
        );
        this.pausedUntil = this.deps.now() + wait;
        this.deps.logger.warn(
            `[afk-mover] ${reason}. Paused for ${Math.ceil(wait / 60_000)} minutes.`
        );
    }

    private reportUnreadable(): void {
        const count = this.deps.tracker.takeUnreadable();
        if (count)
            this.deps.logger.warn(
                `[afk-mover] ${count} voice states had an unknown format. Their members are not moved.`
            );
    }

    /** Warns once per setting, and again if it is turned back on. */
    private warnBuiltIn(channelId: string | null): void {
        if (channelId === this.warnedChannelId) return;
        this.warnedChannelId = channelId;
        if (channelId)
            this.deps.logger.warn(
                '[afk-mover] The community still has a built-in AFK channel. Fluxer apps can still move members who stream or watch. Set it to "No AFK channel" once this add-on makes the moves.'
            );
    }
}
