/** The base guild link a cycle syncs. */
export interface LinkedGuild {
    readonly id: string;
    readonly discordGuildId: string;
    readonly fluxerGuildId: string;
}
