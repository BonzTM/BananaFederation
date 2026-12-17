import { EmbedBuilder, type Client } from 'discord.js';
import type { Sequelize } from 'sequelize';
import DiscordCommandHandler, {
    type DiscordCommandHandlerMessage,
} from '../core/commands/DiscordCommandHandler';
import { SyncDiscordCommandHandler } from '../modules/guild-sync/commandHandler';
import type { LinkedGuild } from '../core/mapping/guildLink';
import { PostgresHistoryStore } from '../modules/history';
import { PostgresGuildSyncStore } from '../modules/guild-sync';
import type { StatusSignal } from '../modules/guild-sync';
import { PendingResets } from '../modules/guild-sync';
import type { ThreadResetLauncher } from '../modules/guild-sync';
import { EmbedColors } from '../core/commands/embeds';
import type { ModulesConfig } from '../core/config/modules';
import type { ModuleDatabaseState } from '../core/db/moduleMigrator';
import { moduleDatabaseState } from '../core/modules/state';

/** Builds a command handler once the relay has created the Discord client. */
export type DiscordCommandFactory = (client: Client) => DiscordCommandHandler;

export interface AddonCommandDeps {
    readonly sequelize: Sequelize;
    readonly findGuildLink: (
        discordGuildId: string
    ) => Promise<LinkedGuild | null>;
    readonly discordOwnerId: string | null;
    readonly isChannelLinked: (discordChannelId: string) => Promise<boolean>;
    /** Asks guild-sync to update a link's status message after a change. */
    readonly statusSignal?: StatusSignal;
    /** Starts `sync reset-threads` in guild-sync, once it runs. */
    readonly threadReset?: ThreadResetLauncher;
}

export const MODULES_OFF_REPLY =
    'Add-ons are off because their database migrations failed. The relay keeps running; check the logs and restart.';

/** The `sync` command while the add-ons are off: it says so. */
export class ModulesOffCommandHandler extends DiscordCommandHandler {
    async handleCommand(message: DiscordCommandHandlerMessage): Promise<void> {
        await message.reply({
            embeds: [
                new EmbedBuilder()
                    .setTitle('Guild sync')
                    .setDescription(MODULES_OFF_REPLY)
                    .setColor(EmbedColors.Error)
                    .setFooter(this.footer(message))
                    .setTimestamp(),
            ],
        });
    }
}

/**
 * Extra Discord commands the enabled add-ons need, by command name.
 * Empty when add-ons are off, so the relay's command list is unchanged.
 */
export function moduleDiscordCommands(
    config: ModulesConfig,
    deps: AddonCommandDeps,
    databaseState: ModuleDatabaseState | null = moduleDatabaseState()
): Readonly<Record<string, DiscordCommandFactory>> {
    if (!config.guildSync) return {};
    // Admins still get an answer, not "Unknown command".
    if (databaseState === 'failed') {
        return { sync: (client) => new ModulesOffCommandHandler(client) };
    }
    const store = new PostgresGuildSyncStore(deps.sequelize);
    const history = new PostgresHistoryStore(deps.sequelize);
    const threadReset = deps.threadReset
        ? {
              pending: new PendingResets(),
              launcher: deps.threadReset,
              allowApply: config.allowApply,
              userId: config.resetUserId ?? null,
          }
        : undefined;
    return {
        sync: (client) =>
            new SyncDiscordCommandHandler(client, {
                store,
                findLink: deps.findGuildLink,
                allowApply: config.allowApply,
                ownerId: deps.discordOwnerId,
                isChannelLinked: deps.isChannelLinked,
                changed: (id) => deps.statusSignal?.notify(id),
                retryHistory: config.history
                    ? (linkId, now) => history.retryFailed(linkId, now)
                    : undefined,
                threadReset,
                now: () => new Date(),
            }),
    };
}
