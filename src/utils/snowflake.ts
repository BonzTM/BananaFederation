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
