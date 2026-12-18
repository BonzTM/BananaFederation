// Discord and Fluxer share the epoch and bit layout. Callers validate
// provider IDs and choose how to handle missing or out-of-range values.
const EPOCH_MS = 1_420_070_400_000;
export const TIMESTAMP_SHIFT = BigInt(22);

export function snowflakeMillis(id: bigint) {
    return Number(id >> TIMESTAMP_SHIFT) + EPOCH_MS;
}

export function cutoffBefore(at: number): string {
    const ms = Math.floor(at);
    if (!Number.isFinite(ms) || ms <= EPOCH_MS) return '0';
    return ((BigInt(ms - EPOCH_MS) << TIMESTAMP_SHIFT) - BigInt(1)).toString();
}

/**
 * Allowed clock difference between this host and the platform: an object
 * stamped up to this long before the intent still counts as after it.
 */
export const CLOCK_SKEW_MS = 2 * 60_000;

/** The creation time of a snowflake ID, or null for anything else. */
export function snowflakeTime(id: string): number | null {
    if (!/^\d{1,20}$/.test(id)) return null;
    return snowflakeMillis(BigInt(id));
}
