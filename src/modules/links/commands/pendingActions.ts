export class PendingActions<T> {
    private pending = new Map<string, { action: T; timer: NodeJS.Timeout }>();

    public setPending(userId: string, action: T) {
        const existing = this.pending.get(userId);
        if (existing) clearTimeout(existing.timer);
        const timer = setTimeout(
            () => this.pending.delete(userId),
            5 * 60 * 1000
        );
        this.pending.set(userId, { action, timer });
    }

    public takePending(userId: string): T | null {
        const entry = this.pending.get(userId);
        if (!entry) return null;
        clearTimeout(entry.timer);
        this.pending.delete(userId);
        return entry.action;
    }
}
