import type { Transaction } from 'sequelize';
import { GuildLink } from '../entities/GuildLink';

export interface GuildLinkRepository {
    create(discordGuildId: string, fluxerGuildId: string): Promise<GuildLink>;

    findById(id: string, transaction?: Transaction): Promise<GuildLink | null>;

    findByDiscordGuildId(discordGuildId: string): Promise<GuildLink | null>;

    findByFluxerGuildId(fluxerGuildId: string): Promise<GuildLink | null>;

    findAll(): Promise<GuildLink[]>;

    deleteById(id: string, transaction?: Transaction): Promise<void>;
}
