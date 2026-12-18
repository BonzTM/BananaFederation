import type { Transaction } from 'sequelize';
import { nanoid } from 'nanoid';
import { ChannelLink } from '../entities/ChannelLink';
import { ChannelLinkModel, GuildLinkModel } from '../../../../core/db/models';
import { ChannelLinkRepository } from '../repositories/ChannelLinkRepository';

export class SequelizeChannelLinkRepository implements ChannelLinkRepository {
    async create(data: {
        guildLinkId: string;
        discordChannelId: string;
        fluxerChannelId: string;
        discordWebhookId: string;
        discordWebhookToken: string;
        fluxerWebhookId: string;
        fluxerWebhookToken: string;
    }): Promise<ChannelLink> {
        const db = ChannelLinkModel.sequelize;
        if (!db) throw new Error('Database unavailable');
        return db.transaction(async (transaction) => {
            await this.lockGuild(data.guildLinkId, transaction);
            const model = await ChannelLinkModel.create(
                {
                    id: crypto.randomUUID(),
                    linkId: nanoid(10),
                    ...data,
                },
                { transaction }
            );

            if (!model) {
                throw new Error('Failed to create channel link');
            }

            return model.toJSON() as ChannelLink;
        });
    }

    // Serialize channel creation with the guild unlink snapshot.
    private async lockGuild(id: string, transaction: Transaction) {
        const guild = await GuildLinkModel.findByPk(id, {
            transaction,
            lock: transaction.LOCK.UPDATE,
        });
        if (!guild) throw new Error('Guild not linked');
    }

    async findByGuildAndLinkId(
        guildLinkId: string,
        linkId: string
    ): Promise<ChannelLink | null> {
        const model = await ChannelLinkModel.findOne({
            where: { guildLinkId, linkId },
        });

        if (!model) return null;

        return model.toJSON() as ChannelLink;
    }

    async findAllByGuild(
        guildLinkId: string,
        transaction?: Transaction
    ): Promise<ChannelLink[]> {
        if (transaction) await this.lockGuild(guildLinkId, transaction);
        const models = await ChannelLinkModel.findAll({
            transaction,
            where: { guildLinkId },
        });

        return models.map((m) => m.toJSON() as ChannelLink);
    }

    async findById(id: string): Promise<ChannelLink | null> {
        const model = await ChannelLinkModel.findOne({
            where: { id },
        });

        if (!model) return null;

        return model.toJSON() as ChannelLink;
    }

    async findByDiscordChannelId(
        discordChannelId: string
    ): Promise<ChannelLink | null> {
        const model = await ChannelLinkModel.findOne({
            where: { discordChannelId },
        });

        if (!model) return null;

        return model.toJSON() as ChannelLink;
    }

    async findByFluxerChannelId(
        fluxerChannelId: string
    ): Promise<ChannelLink | null> {
        const model = await ChannelLinkModel.findOne({
            where: { fluxerChannelId },
        });

        if (!model) return null;

        return model.toJSON() as ChannelLink;
    }

    async deleteById(id: string): Promise<void> {
        const count = await ChannelLinkModel.destroy({ where: { id } });
        if (count !== 1) throw new Error('Link not found');
    }

    async deleteByGuildLinkId(
        guildLinkId: string,
        transaction?: Transaction
    ): Promise<void> {
        await ChannelLinkModel.destroy({ transaction, where: { guildLinkId } });
    }

    async getChannelLinksCount(): Promise<number> {
        return await ChannelLinkModel.count();
    }
}
