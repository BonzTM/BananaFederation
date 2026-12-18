import type { Transaction } from 'sequelize';
import type { CachedMessageLinkRepository } from './CachedMessageLinkRepository';
import NodeCache from 'node-cache';
import { ChannelLink } from '../entities/ChannelLink';
import { ChannelLinkRepository } from '../repositories/ChannelLinkRepository';

export class CachedChannelLinkRepository implements ChannelLinkRepository {
    private generation = 0;
    private cache: NodeCache;

    constructor(
        private readonly repository: ChannelLinkRepository,
        ttlSeconds: number,
        private readonly messages: Pick<
            CachedMessageLinkRepository,
            'invalidateLinks'
        >
    ) {
        this.cache = new NodeCache({ stdTTL: ttlSeconds });
    }

    private guildKey(guildLinkId: string, linkId: string) {
        return `guild:${guildLinkId}:link:${linkId}`;
    }

    private guildAllKey(guildLinkId: string) {
        return `guild:${guildLinkId}:all`;
    }

    private discordKey(discordChannelId: string) {
        return `discord:${discordChannelId}`;
    }

    private fluxerKey(fluxerChannelId: string) {
        return `fluxer:${fluxerChannelId}`;
    }

    private countKey() {
        return 'channel_links:count';
    }

    async create(data: {
        guildLinkId: string;
        discordChannelId: string;
        fluxerChannelId: string;
        discordWebhookId: string;
        discordWebhookToken: string;
        fluxerWebhookId: string;
        fluxerWebhookToken: string;
    }): Promise<ChannelLink> {
        const created = await this.repository.create(data);

        this.cache.set(
            this.guildKey(created.guildLinkId, created.linkId),
            created
        );
        this.cache.set(this.discordKey(created.discordChannelId), created);
        this.cache.set(this.fluxerKey(created.fluxerChannelId), created);

        this.generation++;
        this.cache.del(this.guildAllKey(created.guildLinkId));
        this.cache.del(this.countKey());

        return created;
    }

    async findByGuildAndLinkId(
        guildLinkId: string,
        linkId: string
    ): Promise<ChannelLink | null> {
        const key = this.guildKey(guildLinkId, linkId);

        const cached = this.cache.get<ChannelLink>(key);
        if (cached) return cached;

        const generation = this.generation;
        const result = await this.repository.findByGuildAndLinkId(
            guildLinkId,
            linkId
        );

        if (result && generation === this.generation) {
            this.cache.set(key, result);
        }

        return result;
    }

    async findAllByGuild(
        guildLinkId: string,
        transaction?: Transaction
    ): Promise<ChannelLink[]> {
        if (transaction)
            return this.repository.findAllByGuild(guildLinkId, transaction);
        const key = this.guildAllKey(guildLinkId);

        const cached = this.cache.get<ChannelLink[]>(key);
        if (cached) return cached;

        const generation = this.generation;
        const result = await this.repository.findAllByGuild(guildLinkId);

        if (generation === this.generation) this.cache.set(key, result);

        return result;
    }

    async findById(id: string): Promise<ChannelLink | null> {
        const cached = this.cache.get<ChannelLink>(id);
        if (cached) return cached;

        const generation = this.generation;
        const result = await this.repository.findById(id);
        if (result && generation === this.generation) {
            this.cache.set(id, result);
        }
        return result;
    }

    async findByDiscordChannelId(
        discordChannelId: string
    ): Promise<ChannelLink | null> {
        const key = this.discordKey(discordChannelId);

        const cached = this.cache.get<ChannelLink>(key);
        if (cached) return cached;

        const generation = this.generation;
        const result =
            await this.repository.findByDiscordChannelId(discordChannelId);

        if (result && generation === this.generation) {
            this.cache.set(key, result);
        }

        return result;
    }

    async findByFluxerChannelId(
        fluxerChannelId: string
    ): Promise<ChannelLink | null> {
        const key = this.fluxerKey(fluxerChannelId);

        const cached = this.cache.get<ChannelLink>(key);
        if (cached) return cached;

        const generation = this.generation;
        const result =
            await this.repository.findByFluxerChannelId(fluxerChannelId);

        if (result && generation === this.generation) {
            this.cache.set(key, result);
        }

        return result;
    }

    async deleteById(id: string): Promise<void> {
        const existing = await this.repository.findById(id);
        if (!existing) throw new Error('Link not found');

        await this.repository.deleteById(id);

        this.generation++;
        this.messages.invalidateLinks('channelLinkId', id);
        this.cache.del(id);
        this.cache.del(this.guildKey(existing.guildLinkId, existing.linkId));
        this.cache.del(this.discordKey(existing.discordChannelId));
        this.cache.del(this.fluxerKey(existing.fluxerChannelId));
        this.cache.del(this.guildAllKey(existing.guildLinkId));
        this.cache.del(this.countKey());
    }

    async deleteByGuildLinkId(
        guildLinkId: string,
        transaction?: Transaction
    ): Promise<void> {
        const existingLinks = await this.repository.findAllByGuild(
            guildLinkId,
            transaction
        );

        await this.repository.deleteByGuildLinkId(guildLinkId, transaction);
        const invalidate = () => {
            this.generation++;
            this.messages.invalidateLinks('guildLinkId', guildLinkId);
            existingLinks.forEach((link) => {
                this.cache.del(link.id);
                this.cache.del(this.guildKey(link.guildLinkId, link.linkId));
                this.cache.del(this.discordKey(link.discordChannelId));
                this.cache.del(this.fluxerKey(link.fluxerChannelId));
            });
            this.cache.del(this.guildAllKey(guildLinkId));
            this.cache.del(this.countKey());
        };
        if (transaction) transaction.afterCommit(invalidate);
        else invalidate();
    }

    async getChannelLinksCount(): Promise<number> {
        const key = this.countKey();

        const cached = this.cache.get<number>(key);
        if (cached !== undefined) return cached;

        const generation = this.generation;
        const count = await this.repository.getChannelLinksCount();
        if (generation === this.generation) this.cache.set(key, count);
        return count;
    }
}
