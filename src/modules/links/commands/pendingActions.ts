export class PendingActions<T> {
    private pending = new Map<string, { action: T; timer: NodeJS.Timeout }>();

    public setPending(
        guildId: string | null | undefined,
        authorId: string,
        action: T
    ) {
        if (!guildId) return;
        const key = JSON.stringify([guildId, authorId]);
        const existing = this.pending.get(key);
        if (existing) clearTimeout(existing.timer);
        const timer = setTimeout(() => this.pending.delete(key), 5 * 60 * 1000);
        this.pending.set(key, { action, timer });
    }

    public takePending(
        guildId: string | null | undefined,
        authorId: string
    ): T | null {
        if (!guildId) return null;
        const key = JSON.stringify([guildId, authorId]);
        const entry = this.pending.get(key);
        if (!entry) return null;
        clearTimeout(entry.timer);
        this.pending.delete(key);
        return entry.action;
    }
}
