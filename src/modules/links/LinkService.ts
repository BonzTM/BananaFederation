import type { Sequelize } from 'sequelize';
import { MessageLinkRepository } from './db/repositories/MessageLinkRepository';
import { ChannelLinkRepository } from './db/repositories/ChannelLinkRepository';
import { GuildLinkRepository } from './db/repositories/GuildLinkRepository';

type Conflict = `${'Discord' | 'Fluxer'} ${'guild' | 'channel'} already linked`;
// Preserve the plain Error logged by chat. Only messages issued here are public.
const conflicts = new WeakMap<Error, Conflict>();
export function alreadyLinked(
    platform: 'Discord' | 'Fluxer',
    resource: 'guild' | 'channel'
) {
    const message: Conflict = `${platform} ${resource} already linked`;
    const error = new Error(message);
    conflicts.set(error, message);
    return error;
}

export function conflictMessage(error: unknown): Conflict | undefined {
    return error instanceof Error ? conflicts.get(error) : undefined;
}

export class LinkService {
    constructor(
        private guildRepo: GuildLinkRepository,
        private channelRepo: ChannelLinkRepository,
        private messageRepo: MessageLinkRepository,
        private db: Pick<Sequelize, 'transaction'>
    ) {}

    async getGuildLinkById(id: string) {
        return this.guildRepo.findById(id);
    }

    async getGuildLinkForDiscordGuild(discordGuildId: string) {
        return this.guildRepo.findByDiscordGuildId(discordGuildId);
    }

    async getGuildLinkForFluxerGuild(fluxerGuildId: string) {
        return this.guildRepo.findByFluxerGuildId(fluxerGuildId);
    }

    async getAllGuildLinks() {
        return this.guildRepo.findAll();
    }

    async canPreviewGuild(
        platform: 'Discord' | 'Fluxer',
        local: string,
        remote: string
    ) {
        if (!local || !remote) return false;
        if (platform === 'Discord') {
            const link = await this.guildRepo.findByFluxerGuildId(remote);
            return !link || link.discordGuildId === local;
        }
        const link = await this.guildRepo.findByDiscordGuildId(remote);
        return !link || link.fluxerGuildId === local;
    }

    async createGuildLink(discordGuildId: string, fluxerGuildId: string) {
        const existingDiscordLink =
            await this.guildRepo.findByDiscordGuildId(discordGuildId);
        if (existingDiscordLink) {
            throw alreadyLinked('Discord', 'guild');
        }

        const existingFluxerLink =
            await this.guildRepo.findByFluxerGuildId(fluxerGuildId);
        if (existingFluxerLink) {
            throw alreadyLinked('Fluxer', 'guild');
        }

        return this.guildRepo.create(discordGuildId, fluxerGuildId);
    }

    async removeGuildLinkFromDiscord(guildId: string, expectedId?: string) {
        const link = await this.guildRepo.findByDiscordGuildId(guildId);
        return this.removeGuildLink(link?.id, expectedId);
    }

    async removeGuildLinkFromFluxer(guildId: string, expectedId?: string) {
        const link = await this.guildRepo.findByFluxerGuildId(guildId);
        return this.removeGuildLink(link?.id, expectedId);
    }

    private async removeGuildLink(id: string | undefined, expectedId?: string) {
        if (!id || (expectedId !== undefined && expectedId !== id))
            throw new Error('Guild not linked');
        return this.db.transaction(async (transaction) => {
            const links = await this.channelRepo.findAllByGuild(
                id,
                transaction
            );
            await this.messageRepo.deleteByGuildLinkId(id, transaction);
            await this.channelRepo.deleteByGuildLinkId(id, transaction);
            await this.guildRepo.deleteById(id, transaction);
            return links;
        });
    }

    async assertChannelsAvailable(
        discordChannelId: string,
        fluxerChannelId: string
    ) {
        const existingDiscordChannelLink =
            await this.channelRepo.findByDiscordChannelId(discordChannelId);
        if (existingDiscordChannelLink) {
            throw alreadyLinked('Discord', 'channel');
        }

        const existingFluxerChannelLink =
            await this.channelRepo.findByFluxerChannelId(fluxerChannelId);
        if (existingFluxerChannelLink) {
            throw alreadyLinked('Fluxer', 'channel');
        }
    }

    async createChannelLink({
        guildLinkId,
        discordChannelId,
        fluxerChannelId,
        discordWebhookId,
        discordWebhookToken,
        fluxerWebhookId,
        fluxerWebhookToken,
    }: {
        guildLinkId: string;
        discordChannelId: string;
        fluxerChannelId: string;
        discordWebhookId: string;
        discordWebhookToken: string;
        fluxerWebhookId: string;
        fluxerWebhookToken: string;
    }) {
        await this.assertChannelsAvailable(discordChannelId, fluxerChannelId);
        return this.channelRepo.create({
            guildLinkId,
            discordChannelId,
            fluxerChannelId,
            discordWebhookId,
            discordWebhookToken,
            fluxerWebhookId,
            fluxerWebhookToken,
        });
    }

    async removeChannelLinkForDiscord(
        discordGuildId: string,
        linkId: string,
        expectedRowId?: string
    ) {
        const guildLink =
            await this.guildRepo.findByDiscordGuildId(discordGuildId);
        if (!guildLink) {
            throw new Error('Guild not linked');
        }

        const channelLink = await this.channelRepo.findByGuildAndLinkId(
            guildLink.id,
            linkId
        );

        if (
            !channelLink ||
            (expectedRowId !== undefined && channelLink.id !== expectedRowId)
        ) {
            throw new Error('Link not found');
        }

        await this.channelRepo.deleteById(channelLink.id);

        return channelLink;
    }

    async removeChannelLinkForFluxer(
        fluxerGuildId: string,
        linkId: string,
        expectedRowId?: string
    ) {
        const guildLink =
            await this.guildRepo.findByFluxerGuildId(fluxerGuildId);
        if (!guildLink) {
            throw new Error('Guild not linked');
        }

        const channelLink = await this.channelRepo.findByGuildAndLinkId(
            guildLink.id,
            linkId
        );

        if (
            !channelLink ||
            (expectedRowId !== undefined && channelLink.id !== expectedRowId)
        ) {
            throw new Error('Link not found');
        }

        await this.channelRepo.deleteById(channelLink.id);

        return channelLink;
    }

    async getChannelLinksForDiscordGuild(discordGuildId: string) {
        const guildLink =
            await this.guildRepo.findByDiscordGuildId(discordGuildId);
        if (!guildLink) {
            throw new Error('Guild not linked');
        }

        return this.channelRepo.findAllByGuild(guildLink.id);
    }

    async getChannelLinksForFluxerGuild(fluxerGuildId: string) {
        const guildLink =
            await this.guildRepo.findByFluxerGuildId(fluxerGuildId);
        if (!guildLink) {
            throw new Error('Guild not linked');
        }

        return this.channelRepo.findAllByGuild(guildLink.id);
    }

    async getChannelLinkById(id: string) {
        return this.channelRepo.findById(id);
    }

    async getChannelLinkByDiscordChannelId(discordChannelId: string) {
        return this.channelRepo.findByDiscordChannelId(discordChannelId);
    }

    async getChannelLinkByFluxerChannelId(fluxerChannelId: string) {
        return this.channelRepo.findByFluxerChannelId(fluxerChannelId);
    }

    async getMessageLinkByDiscordMessageId(discordMessageId: string) {
        return this.messageRepo.getMessageLinkByDiscordMessageId(
            discordMessageId
        );
    }

    async getMessageLinkByFluxerMessageId(fluxerMessageId: string) {
        return this.messageRepo.getMessageLinkByFluxerMessageId(
            fluxerMessageId
        );
    }

    async createMessageLink({
        discordMessageId,
        fluxerMessageId,
        guildLinkId,
        channelLinkId,
    }: {
        discordMessageId: string;
        fluxerMessageId: string;
        guildLinkId: string;
        channelLinkId: string;
    }) {
        return this.messageRepo.createMessageLink(
            guildLinkId,
            channelLinkId,
            discordMessageId,
            fluxerMessageId
        );
    }

    async deleteMessageLink(id: string) {
        return this.messageRepo.deleteMessageLink(id);
    }
}
