import { webhookName } from '../relay';

/** The names Discord holds for one member of one server. */
export interface DiscordNames {
    /** The server nickname, or null. */
    readonly nick: string | null;
    readonly globalName: string | null;
    readonly username: string;
}

/**
 * The name a Fluxer copy shows, exactly as the relay picks it: the server
 * nickname, else the global display name, else the username
 * (src/modules/relay/fidelity/sources.ts discordAuthor), falling back to the
 * username when Fluxer would refuse the name (fidelity/view.ts finishWith).
 */
export function copyName(names: DiscordNames): string {
    const display = names.nick ?? names.globalName ?? names.username;
    return webhookName(display, 'fluxer') ?? names.username;
}
