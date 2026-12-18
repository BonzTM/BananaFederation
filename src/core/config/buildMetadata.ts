// Build links can be visible to everyone in chat. Never infer a repository
// URL from the checkout. Its remote may contain credentials.
export function buildMetadata(revision?: string, url?: string) {
    const commit =
        revision && /^[a-f0-9]{7,40}$/i.test(revision)
            ? revision.toLowerCase()
            : null;
    if (!commit || !url || url.length > 512)
        return { commit, repository: null };
    if (!/^https:\/\/[a-z0-9.-]+(?:\/[a-z0-9_.-]+){2,}$/i.test(url))
        return { commit, repository: null };
    try {
        const parsed = new URL(url);
        if (parsed.href !== url || parsed.hostname.endsWith('.'))
            return { commit, repository: null };
        return { commit, repository: url.replace(/\.git$/, '') };
    } catch {
        return { commit, repository: null };
    }
}
