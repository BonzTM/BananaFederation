/**
 * Add-on configuration, parsed from the environment once at startup.
 *
 * Add-ons default to off. Apply mode is never accepted from the
 * environment: an admin switches it on per guild link (safety guard 9).
 * The environment only decides whether that switch is allowed at all.
 */

export { DEFAULT_ARCHIVE_MIN_FREE_GB } from './config';

/** BF_FLUXER_DB_*: the connection to Fluxer's Postgres. */
export interface FluxerDbSettings {
    readonly host: string;
    readonly port: number;
    readonly database: string;
    readonly user: string;
    readonly password: string;
}

/** BF_AFK_*: who the AFK mover moves, where to and when. */
export interface AfkConfig {
    readonly channelId: string;
    readonly timeoutMs: number;
    /** Fluxer voice channel IDs nobody is moved out of. */
    readonly excludedChannels: ReadonlySet<string>;
    /** On by default: moves are logged, not made. */
    readonly dryRun: boolean;
}

export type ModuleMode = 'read-only' | 'dry-run' | 'apply';

export interface ModulesConfig {
    readonly enabled: boolean;
    readonly guildSync: boolean;
    readonly history: boolean;
    readonly identity: boolean;
    /**
     * BF_ADDON_ARCHIVE: keeps a local copy of Discord messages, member
     * names and files (src/modules/archive). Absent while add-ons are off.
     */
    readonly archive?: boolean;
    /** BF_ARCHIVE_DIR: the volume for archived files. Set when archive is on. */
    readonly archiveDir?: string;
    /** Exact channel and thread IDs for local historical reconciliation. */
    readonly archiveReviewChannels?: ReadonlySet<string>;
    /**
     * BF_ARCHIVE_MIN_FREE_GB: file downloads pause while the volume has
     * less free space than this. Defaults to 20.
     */
    readonly archiveMinFreeGb?: number;
    /**
     * BF_ADDON_NAME_SYNC: puts each Discord member's current name on every
     * Fluxer copy of their messages (src/modules/name-sync). Absent while add-ons
     * are off.
     */
    readonly nameSync?: boolean;
    readonly messageOwnership?: boolean;
    /**
     * BF_ADDON_AFK_MOVER: moves idle members to a Fluxer voice channel
     * (src/modules/afk-mover). Absent while add-ons are off.
     */
    readonly afkMover?: boolean;
    /** BF_AFK_*. Set when the AFK mover is on. */
    readonly afk?: AfkConfig;
    /** BF_FLUXER_DB_*: Fluxer's database. Set when name sync is on. */
    readonly fluxerDb?: FluxerDbSettings;
    readonly initialMode: Exclude<ModuleMode, 'apply'>;
    /** BF_ADDONS_ALLOW_APPLY. Without it, no add-on writes to a server. */
    readonly allowApply: boolean;
    /**
     * BF_ADDONS_EXCLUDE_CHANNELS: Discord channel or category IDs the
     * add-ons never copy, bridge or import. A category covers its channels.
     */
    readonly excludedChannels: ReadonlySet<string>;
    /**
     * BF_HISTORY_INLINE_MAX: channels with more messages than this get
     * their history in a Fluxer thread and are bridged at once. Unset or
     * 0 (the default) imports every channel inline.
     */
    readonly historyInlineMax?: number;
    /**
     * BF_HISTORY_SEND_INTERVAL_MS: the wait after each history copy, per
     * webhook. Unset: SEND_INTERVAL_MS, which keeps under Fluxer's webhook
     * rate limit. Lower it only while that limit is off.
     */
    readonly historySendIntervalMs?: number;
    /**
     * BF_ADDONS_RESET_USER_ID: the one Discord user who may run
     * `sync reset-threads`. Absent when unset.
     */
    readonly resetUserId?: string;
}
