import type { Transaction } from 'sequelize';
import { GuildLink } from '../entities/GuildLink';
import { GuildLinkModel } from '../../../../core/db/models';
import { GuildLinkRepository } from '../repositories/GuildLinkRepository';

export class SequelizeGuildLinkRepository implements GuildLinkRepository {
    async findById(id: string, transaction?: Transaction) {
        const model = await GuildLinkModel.findOne({
            transaction,
            where: { id },
        });

        if (!model) return null;

        return model.toJSON() as GuildLink;
    }

    async findByDiscordGuildId(discordGuildId: string) {
        const model = await GuildLinkModel.findOne({
            where: { discordGuildId },
        });

        if (!model) return null;

        return model.toJSON() as GuildLink;
    }

    async findByFluxerGuildId(fluxerGuildId: string) {
        const model = await GuildLinkModel.findOne({
            where: { fluxerGuildId },
        });

        if (!model) return null;

        return model.toJSON() as GuildLink;
    }

    async create(discordGuildId: string, fluxerGuildId: string) {
        const model = await GuildLinkModel.create({
            id: crypto.randomUUID(),
            discordGuildId,
            fluxerGuildId,
        });

        return model.toJSON() as GuildLink;
    }

    async findAll() {
        const models = await GuildLinkModel.findAll();
        return models.map((m) => m.toJSON() as GuildLink);
    }

    async deleteById(id: string, transaction?: Transaction) {
        const count = await GuildLinkModel.destroy({
            transaction,
            where: { id },
        });
        if (count !== 1) throw new Error('Guild not linked');
    }
}
