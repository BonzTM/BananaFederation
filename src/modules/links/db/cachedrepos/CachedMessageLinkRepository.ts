import type { Transaction } from 'sequelize';
import { LRUCache } from 'lru-cache';
import { MessageLink } from '../entities/MessageLink';
import { MessageLinkRepository } from '../repositories/MessageLinkRepository';

export class CachedMessageLinkRepository implements MessageLinkRepository {
    private generation = 0;
    private countGeneration = 0;
    private cache: LRUCache<string, MessageLink>;
    private metaCache: LRUCache<string, number>;

    constructor(
        private readonly repository: MessageLinkRepository,
        maxEntries = 15_000
    ) {
        this.cache = new LRUCache<string, MessageLink>({
            max: maxEntries,
        });
        this.metaCache = new LRUCache<string, number>({
            max: 100,
            ttl: 60_000,
        });
    }

    private idKey(id: string) {
        return `id:${id}`;
    }

    private discordKey(discordMessageId: string) {
        return `discord:${discordMessageId}`;
    }

    private fluxerKey(fluxerMessageId: string) {
        return `fluxer:${fluxerMessageId}`;
    }

    async createMessageLink(
        guildLinkId: string,
        channelLinkId: string,
        discordMessageId: string,
        fluxerMessageId: string
    ): Promise<void> {
        await this.repository.createMessageLink(
            guildLinkId,
            channelLinkId,
            discordMessageId,
            fluxerMessageId
        );

        this.invalidateCount();
        const generation = this.generation;
        const created =
            await this.repository.getMessageLinkByDiscordMessageId(
                discordMessageId
            );

        if (created && generation === this.generation) {
            this.primeCache(created);
        }
    }

    async deleteMessageLink(id: string): Promise<void> {
        const existing = await this.repository.getMessageLinkById(id);

        await this.repository.deleteMessageLink(id);

        this.generation++;
        this.invalidateCount();
        if (!existing) return;

        this.cache.delete(this.idKey(existing.id));
        this.cache.delete(this.discordKey(existing.discordMessageId));
        this.cache.delete(this.fluxerKey(existing.fluxerMessageId));
    }

    async deleteByGuildLinkId(
        guildLinkId: string,
        transaction?: Transaction
    ): Promise<void> {
        await this.repository.deleteByGuildLinkId(guildLinkId, transaction);
        const invalidate = () =>
            this.invalidateLinks('guildLinkId', guildLinkId);
        if (transaction) transaction.afterCommit(invalidate);
        else invalidate();
    }

    async deleteByChannelLinkId(channelLinkId: string): Promise<void> {
        await this.repository.deleteByChannelLinkId(channelLinkId);
        this.invalidateLinks('channelLinkId', channelLinkId);
    }

    // Channel deletions cascade in PostgreSQL without a message repository call.
    invalidateLinks(field: 'channelLinkId' | 'guildLinkId', id: string) {
        this.generation++;
        this.invalidateCount();
        const keys: string[] = [];
        for (const [key, value] of this.cache.entries()) {
            if (value[field] === id) keys.push(key);
        }
        for (const key of keys) this.cache.delete(key);
    }

    private invalidateCount() {
        this.countGeneration++;
        this.metaCache.delete('count');
    }

    async getMessageLinkById(id: string): Promise<MessageLink | null> {
        const key = this.idKey(id);
        const cached = this.cache.get(key);
        if (cached) return cached;

        const generation = this.generation;
        const result = await this.repository.getMessageLinkById(id);
        if (!result) return null;

        if (generation === this.generation) this.primeCache(result);
        return result;
    }

    async getMessageLinkByDiscordMessageId(
        discordMessageId: string
    ): Promise<MessageLink | null> {
        const key = this.discordKey(discordMessageId);
        const cached = this.cache.get(key);
        if (cached) return cached;

        const generation = this.generation;
        const result =
            await this.repository.getMessageLinkByDiscordMessageId(
                discordMessageId
            );

        if (!result) return null;

        if (generation === this.generation) this.primeCache(result);
        return result;
    }

    async getMessageLinkByFluxerMessageId(
        fluxerMessageId: string
    ): Promise<MessageLink | null> {
        const key = this.fluxerKey(fluxerMessageId);
        const cached = this.cache.get(key);
        if (cached) return cached;

        const generation = this.generation;
        const result =
            await this.repository.getMessageLinkByFluxerMessageId(
                fluxerMessageId
            );

        if (!result) return null;

        if (generation === this.generation) this.primeCache(result);
        return result;
    }

    async getMessageLinksCount(): Promise<number> {
        const cached = this.metaCache.get('count');
        if (cached !== undefined) return cached;

        const generation = this.countGeneration;
        const count = await this.repository.getMessageLinksCount();
        if (generation === this.countGeneration)
            this.metaCache.set('count', count);
        return count;
    }

    private primeCache(entity: MessageLink) {
        this.cache.set(this.idKey(entity.id), entity);
        this.cache.set(this.discordKey(entity.discordMessageId), entity);
        this.cache.set(this.fluxerKey(entity.fluxerMessageId), entity);
    }
}
