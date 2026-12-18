/**
 * Relay catch-up settings, read once at startup. Catch-up belongs to the
 * relay, not to an add-on, so it runs whether add-ons are on or off.
 */

export interface CatchUpConfig {
    /** BF_RELAY_CATCH_UP. Default on. */
    readonly enabled: boolean;
    /** BF_RELAY_CATCH_UP_MAX_AGE_HOURS, in ms: older messages stay missed. */
    readonly maxAgeMs: number;
    /** BF_RELAY_CATCH_UP_MAX_MESSAGES: per channel and direction. */
    readonly maxMessages: number;
}
