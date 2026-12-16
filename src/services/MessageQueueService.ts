import {
    MAX_ATTEMPTS,
    validMessageId,
    disposition,
    retryAt,
    type ChannelCopy,
    type Direction,
} from './relayAttempt';
import type MetricsService from './MetricsService';
import { Op } from 'sequelize';
import { QueuedMessageModel } from '../db/models/QueuedMessageModel';
import WebhookEmbed from './WebhookEmbed';
import { LinkService } from './LinkService';
import {
    WebhookAttachment,
    WebhookMessageData,
    WebhookService,
} from './WebhookService';
import logger from '../utils/logging/logger';
import {
    isFluxerApiBlockError,
    isFluxerApiBlocked,
    markFluxerApiBlocked,
} from '../utils/fluxerApiGuard';
import type { ChannelLink } from '../db/entities/ChannelLink';
import { KeyedQueue } from '../relay-extras/queue';
import type { CopyFidelity } from '../relay-extras/fidelity/types';

export type SerializableEmbed = ReturnType<WebhookEmbed['toPlainObject']>;

export type SerializableWebhookMessageData = {
    content: string;
    username: string;
    avatarURL: string;
    attachments?: WebhookAttachment[];
    embeds?: SerializableEmbed[];
    fidelity?: CopyFidelity; // Fork: plain JSON (relay-extras/fidelity)
};

export function toSerializable(
    data: WebhookMessageData
): SerializableWebhookMessageData {
    return {
        ...data,
        embeds: data.embeds?.map((e) => e.toPlainObject()),
    };
}

function toWebhookMessageData(
    data: SerializableWebhookMessageData
): WebhookMessageData {
    return {
        ...data,
        embeds: data.embeds?.map((e) => WebhookEmbed.fromPlainObject(e)),
    };
}

const RETAIN_FAILURE_MS = 7 * 24 * 60 * 60_000;
type QueueMetrics = Pick<
    MetricsService,
    | 'queueAt'
    | 'queueAge'
    | 'queueReview'
    | 'messagesRelayed'
    | 'messageRelayErrors'
>;

export default class MessageQueueService {
    private drainInterval: ReturnType<typeof setInterval> | null = null;

    private draining: Promise<void> | null = null;
    private readonly pending = new KeyedQueue();

    constructor(
        private readonly ttlMs: number,
        private readonly metrics?: QueueMetrics
    ) {
        if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0)
            throw new Error('Invalid queue TTL');
    }

    // A channel create, including a recovery replay, shares the drain's per-source lock.
    async submit(
        copy: ChannelCopy,
        webhooks: WebhookService,
        links: LinkService
    ) {
        const { direction, sourceMessageId, channelLinkId, payload } = copy;
        await this.pending.run(direction + sourceMessageId, async () => {
            if (
                await QueuedMessageModel.findOne({
                    where: { direction, sourceMessageId },
                })
            )
                return;
            const entry = QueuedMessageModel.build({
                direction,
                sourceMessageId,
                channelLinkId,
                payload: '{}',
            });
            await this.retry(entry, webhooks, links, payload);
        });
    }

    async enqueue(
        direction: Direction,
        channelLinkId: string,
        sourceMessageId: string,
        payload: SerializableWebhookMessageData,
        deliveredMessageId?: string
    ): Promise<void> {
        await this.pending.run(direction + sourceMessageId, async () => {
            const where = { direction, sourceMessageId };
            if (await QueuedMessageModel.findOne({ where })) return;
            await QueuedMessageModel.create({
                ...where,
                channelLinkId,
                deliveredMessageId,
                payload: deliveredMessageId ? '{}' : JSON.stringify(payload),
            });
        });
    }

    // Resolve any receipt first. An edit of an unsent message replaces its
    // payload under the same lock as the drain, without extending its TTL.
    async beforeChange(
        direction: Direction,
        sourceMessageId: string,
        links: LinkService,
        edit?: (guildId: string) => Promise<WebhookMessageData>
    ) {
        let handled = false;
        await this.pending.run(direction + sourceMessageId, async () => {
            const where = { direction, sourceMessageId };
            const row = await QueuedMessageModel.findOne({ where });
            if (!row) return;
            if (row.uncertain) {
                await row.update({
                    lastError: edit
                        ? 'Edit during unknown delivery'
                        : 'Delete during unknown delivery',
                });
                handled = true;
                return;
            }
            if (row.deliveredMessageId) {
                await this.restoreReceipt(row, links, row.deliveredMessageId);
                return;
            }
            handled = true;
            if (!edit) {
                await QueuedMessageModel.destroy({
                    where: {
                        ...where,
                        uncertain: false,
                        deliveredMessageId: null,
                    },
                });
                return;
            }
            if (row.retryCount >= MAX_ATTEMPTS) return;
            await this.revise(row, links, edit);
        });
        return handled;
    }

    private async revise(
        row: QueuedMessageModel,
        links: LinkService,
        edit: (guildId: string) => Promise<WebhookMessageData>
    ) {
        try {
            const channel = await links.getChannelLinkById(row.channelLinkId);
            if (!channel) throw new Error('Queue link missing');
            const guild = await links.getGuildLinkById(channel.guildLinkId);
            if (!guild) throw new Error('Queue guild missing');
            const id =
                row.direction === 'discord_to_fluxer'
                    ? guild.fluxerGuildId
                    : guild.discordGuildId;
            const data = await edit(id);
            await QueuedMessageModel.update(
                { payload: JSON.stringify(toSerializable(data)) },
                {
                    where: {
                        id: row.id,
                        uncertain: false,
                        deliveredMessageId: null,
                        retryCount: { [Op.lt]: MAX_ATTEMPTS },
                        createdAt: {
                            [Op.gte]: new Date(Date.now() - this.ttlMs),
                        },
                    },
                }
            );
        } catch {
            await row.update({
                payload: '{}',
                lastError: 'Edit failed',
                retryCount: MAX_ATTEMPTS,
            });
            throw new Error('Queued edit needs review');
        }
    }

    private async restoreReceipt(
        row: QueuedMessageModel,
        links: LinkService,
        id: string
    ) {
        if (!validMessageId(id)) throw new Error('Invalid delivery receipt');
        const toFluxer = row.direction === 'discord_to_fluxer';
        const existing = toFluxer
            ? await links.getMessageLinkByDiscordMessageId(row.sourceMessageId)
            : await links.getMessageLinkByFluxerMessageId(row.sourceMessageId);
        if (existing) {
            const remote = toFluxer
                ? existing.fluxerMessageId
                : existing.discordMessageId;
            if (remote !== id || existing.channelLinkId !== row.channelLinkId)
                throw new Error('Conflicting delivery receipt');
        } else {
            const channel = await links.getChannelLinkById(row.channelLinkId);
            if (!channel) throw new Error('Receipt channel missing');
            await this.linkCopy(row, links, channel, id);
        }
        await row.destroy();
    }

    drain(webhooks: WebhookService, links: LinkService): Promise<void> {
        this.draining ??= this.drainBatch(webhooks, links).finally(() => {
            this.draining = null;
        });
        return this.draining;
    }

    private async drainBatch(webhooks: WebhookService, links: LinkService) {
        await this.expire();
        const batch = await this.batch();
        for (const item of batch) {
            await this.pending.run(
                item.direction + item.sourceMessageId,
                async () => {
                    const entry = await QueuedMessageModel.findByPk(item.id);
                    if (
                        entry &&
                        !entry.uncertain &&
                        entry.retryCount < MAX_ATTEMPTS &&
                        (!entry.retryAfter ||
                            entry.retryAfter.getTime() <= Date.now())
                    )
                        await this.retry(entry, webhooks, links);
                }
            );
        }
        await this.report();
    }

    private async expire() {
        const now = Date.now();
        const [expired] = await QueuedMessageModel.update(
            { retryCount: MAX_ATTEMPTS, payload: '{}', lastError: 'Expired' },
            {
                where: {
                    createdAt: { [Op.lt]: new Date(now - this.ttlMs) },
                    deliveredMessageId: null,
                    uncertain: false,
                    retryCount: { [Op.lt]: MAX_ATTEMPTS },
                },
            }
        );
        if (expired)
            logger.warn(
                `Message queue expired ${expired} payloads. Review delivery gaps.`
            );
        await QueuedMessageModel.destroy({
            where: {
                createdAt: {
                    [Op.lt]: new Date(
                        now - Math.max(RETAIN_FAILURE_MS, this.ttlMs)
                    ),
                },
                deliveredMessageId: null,
                uncertain: false,
                retryCount: { [Op.gte]: MAX_ATTEMPTS },
            },
        });
    }

    private batch() {
        const eligible = isFluxerApiBlocked()
            ? {
                  [Op.or]: [
                      { direction: 'fluxer_to_discord' },
                      { deliveredMessageId: { [Op.ne]: null } },
                  ],
              }
            : {};
        return QueuedMessageModel.findAll({
            order: [
                ['retryCount', 'ASC'],
                ['createdAt', 'ASC'],
                ['id', 'ASC'],
            ],
            limit: 100,
            where: {
                uncertain: false,
                retryCount: { [Op.lt]: MAX_ATTEMPTS },
                ...eligible,
                [Op.and]: [
                    {
                        [Op.or]: [
                            { retryAfter: null },
                            { retryAfter: { [Op.lte]: new Date() } },
                        ],
                    },
                ],
            },
        });
    }

    private async report() {
        if (!this.metrics) return;
        const oldest = await QueuedMessageModel.findOne({
            attributes: ['createdAt'],
            order: [['createdAt', 'ASC']],
        });
        const review = await QueuedMessageModel.count({
            where: {
                [Op.or]: [
                    { uncertain: true },
                    { retryCount: { [Op.gte]: MAX_ATTEMPTS } },
                ],
            },
        });
        this.metrics.queueAge.set(
            oldest
                ? Math.max(0, (Date.now() - oldest.createdAt.getTime()) / 1000)
                : 0
        );
        this.metrics.queueReview.set(review);
        this.metrics.queueAt.setToCurrentTime();
    }

    private async retry(
        entry: QueuedMessageModel,
        webhooks: WebhookService,
        links: LinkService,
        live?: WebhookMessageData
    ) {
        const toFluxer = entry.direction === 'discord_to_fluxer';
        if (!toFluxer && entry.direction !== 'fluxer_to_discord')
            throw new Error('Unknown direction');
        try {
            if (entry.deliveredMessageId) {
                await this.restoreReceipt(
                    entry,
                    links,
                    entry.deliveredMessageId
                );
                this.metrics?.messagesRelayed.inc({
                    direction: entry.direction,
                });
                return;
            }
            const existing = toFluxer
                ? await links.getMessageLinkByDiscordMessageId(
                      entry.sourceMessageId
                  )
                : await links.getMessageLinkByFluxerMessageId(
                      entry.sourceMessageId
                  );
            const channel = await links.getChannelLinkById(entry.channelLinkId);
            if (existing || !channel) {
                if (!entry.isNewRecord) await entry.destroy();
                return;
            }
            if (toFluxer && isFluxerApiBlocked()) {
                if (live) await this.defer(entry, live);
                return;
            }
            const id = await this.deliver(
                entry,
                channel,
                webhooks,
                live ?? decode(entry.payload)
            );
            if (!id) return;
            await this.linkCopy(entry, links, channel, id);
            await entry.destroy();
            this.metrics?.messagesRelayed.inc({ direction: entry.direction });
        } catch (error) {
            await this.failed(entry, error, live);
        }
    }

    private async linkCopy(
        entry: QueuedMessageModel,
        links: LinkService,
        channel: ChannelLink,
        id: string
    ) {
        const toFluxer = entry.direction === 'discord_to_fluxer';
        await links.createMessageLink({
            discordMessageId: toFluxer ? entry.sourceMessageId : id,
            fluxerMessageId: toFluxer ? id : entry.sourceMessageId,
            guildLinkId: channel.guildLinkId,
            channelLinkId: channel.id,
        });
    }

    private async failed(
        entry: QueuedMessageModel,
        error: unknown,
        live?: WebhookMessageData
    ) {
        if (isFluxerApiBlockError(error)) markFluxerApiBlocked();
        this.metrics?.messageRelayErrors.inc({ direction: entry.direction });
        if (entry.uncertain) {
            logger.error(`Queue entry ${entry.id} needs delivery review`);
            if (entry.isNewRecord)
                throw new Error('Could not reserve delivery');
            return;
        }
        if (
            !entry.deliveredMessageId &&
            (error instanceof InvalidPayload ||
                disposition(error) === 'rejected')
        ) {
            await persist(entry, {
                retryCount: MAX_ATTEMPTS,
                payload: '{}',
                lastError: 'Preparation rejected',
            });
            logger.warn(`Queue entry ${entry.id} needs review before delivery`);
            return;
        }
        const retryCount = entry.retryCount + 1;
        const lastError = entry.deliveredMessageId
            ? 'Receipt pending'
            : 'Delivery failed';
        const payload =
            entry.deliveredMessageId || retryCount >= MAX_ATTEMPTS
                ? '{}'
                : live
                  ? JSON.stringify(toSerializable(live))
                  : entry.payload;
        await persist(entry, {
            retryCount,
            lastError,
            payload,
            retryAfter: entry.deliveredMessageId
                ? null
                : retryAt(error, entry.retryCount, Date.now(), Math.random()),
        });
        logger.warn(
            `Queue entry ${entry.id} attempt ${retryCount} failed (${lastError})`
        );
    }

    private async defer(
        entry: QueuedMessageModel,
        payload: WebhookMessageData,
        error?: unknown
    ) {
        const retryCount = entry.retryCount + 1;
        await persist(entry, {
            uncertain: false,
            retryCount,
            retryAfter: retryAt(
                error,
                entry.retryCount,
                Date.now(),
                Math.random()
            ),
            lastError: 'Throttled',
            payload:
                retryCount >= MAX_ATTEMPTS
                    ? '{}'
                    : JSON.stringify(toSerializable(payload)),
        });
    }

    private async deliver(
        entry: QueuedMessageModel,
        channel: ChannelLink,
        service: WebhookService,
        payload: WebhookMessageData
    ) {
        const send = await prepare(channel, entry.direction, service);
        if (
            !entry.isNewRecord &&
            entry.createdAt?.getTime() < Date.now() - this.ttlMs
        ) {
            await persist(entry, {
                retryCount: MAX_ATTEMPTS,
                payload: '{}',
                lastError: 'Expired',
            });
            return null;
        }
        // Commit the marker before the remote side effect. No message body is
        // needed to hold an ambiguous result across restarts.
        await persist(entry, {
            uncertain: true,
            lastError: 'Outcome unknown',
            payload: '{}',
            retryAfter: null,
        });
        // A failed ORM update may mutate the instance. Never infer that a
        // POST is retryable from that instance after the reservation commits.
        try {
            const result = await send(payload);
            if (!result.ok) {
                await this.rejected(entry, result.error, result.payload);
                return null;
            }
            if (!validMessageId(result.messageId))
                throw new Error('Missing delivery receipt');
            await this.receipt(entry, result.messageId);
            return result.messageId;
        } catch {
            this.metrics?.messageRelayErrors.inc({
                direction: entry.direction,
            });
            logger.error(`Queue entry ${entry.id} needs delivery review`);
            return null;
        }
    }

    private async rejected(
        entry: QueuedMessageModel,
        error: unknown,
        payload: WebhookMessageData
    ) {
        if (isFluxerApiBlockError(error)) markFluxerApiBlocked();
        this.metrics?.messageRelayErrors.inc({ direction: entry.direction });
        const outcome = disposition(error);
        if (outcome === 'throttled') return this.defer(entry, payload, error);
        if (outcome === 'rejected')
            await entry.update({
                uncertain: false,
                retryCount: MAX_ATTEMPTS,
                lastError: 'Rejected',
            });
        logger.warn(`Queue entry ${entry.id} needs review (${outcome})`);
    }

    private async receipt(entry: QueuedMessageModel, id: string) {
        const fields = {
            deliveredMessageId: id,
            payload: '{}',
            uncertain: false,
            lastError: null,
        };
        try {
            await entry.update(fields);
        } catch {
            // Only the database write can be repeated after the POST.
            const [changed] = await QueuedMessageModel.update(fields, {
                where: { id: entry.id },
            });
            if (changed !== 1) throw new Error('Receipt not stored');
            entry.set(fields);
        }
    }

    startDrainInterval(
        webhookService: WebhookService,
        linkService: LinkService,
        intervalMs = 30_000
    ): void {
        this.stopDrainInterval();
        this.drainInterval = setInterval(() => {
            this.drain(webhookService, linkService).catch(() =>
                logger.error('Queue drain interval failed')
            );
        }, intervalMs);
    }

    stopDrainInterval(): void {
        if (this.drainInterval) {
            clearInterval(this.drainInterval);
            this.drainInterval = null;
        }
    }
}

async function persist(
    entry: QueuedMessageModel,
    fields: Partial<
        Pick<
            QueuedMessageModel,
            'retryCount' | 'lastError' | 'payload' | 'retryAfter' | 'uncertain'
        >
    >
) {
    if (entry.isNewRecord) await entry.set(fields).save();
    else await entry.update(fields);
}

class InvalidPayload extends Error {}

function decode(raw: string) {
    try {
        return parsePayload(raw);
    } catch {
        throw new InvalidPayload('Invalid queued message');
    }
}
function parsePayload(raw: string) {
    const data = JSON.parse(raw);
    if (
        typeof data?.content !== 'string' ||
        typeof data.username !== 'string' ||
        (data.embeds !== undefined && !Array.isArray(data.embeds))
    )
        throw new Error('Invalid queued message');
    return toWebhookMessageData(data);
}

async function prepare(
    channel: ChannelLink,
    direction: Direction,
    service: WebhookService
) {
    if (direction === 'discord_to_fluxer') {
        const hook = await service.getFluxerWebhook(
            channel.fluxerWebhookId,
            channel.fluxerWebhookToken
        );
        return (data: WebhookMessageData) =>
            service.sendCopyViaFluxerWebhook(hook, data, false);
    }
    const hook = await service.getDiscordWebhook(
        channel.discordWebhookId,
        channel.discordWebhookToken
    );
    if (!hook) throw new Error('Discord webhook unavailable');
    return async (payload: WebhookMessageData) => {
        try {
            const { messageId } = await service.sendMessageViaDiscordWebhook(
                hook,
                payload
            );
            return { ok: true as const, messageId, payload };
        } catch (error) {
            return { ok: false as const, error, payload };
        }
    };
}
