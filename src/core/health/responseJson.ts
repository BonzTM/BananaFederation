// The caller owns the deadline and cancels the body in finally.
export async function responseJson(res: Response, maxBytes: number) {
    if (
        !Number.isSafeInteger(maxBytes) ||
        maxBytes < 1 ||
        maxBytes > 512 * 1024
    )
        throw new Error('Invalid response limit');
    if (!res.body || Number(res.headers.get('content-length')) > maxBytes)
        throw new Error('Invalid response size');
    const reader = res.body.getReader();
    const bytes = Buffer.allocUnsafe(maxBytes);
    let used = 0;
    try {
        for (let i = 0; i < 2048; i++) {
            const item = await reader.read();
            if (item.done)
                return JSON.parse(
                    new TextDecoder('utf-8', { fatal: true }).decode(
                        bytes.subarray(0, used)
                    )
                ) as unknown;
            if (item.value.length > maxBytes - used)
                throw new Error('Response too large');
            bytes.set(item.value, used);
            used += item.value.length;
        }
        throw new Error('Too many chunks');
    } finally {
        reader.releaseLock();
    }
}
