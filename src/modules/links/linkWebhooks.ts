export interface LinkWebhooks {
    createDiscordWebhook(
        channelId: string,
        name: string
    ): Promise<{ id: string; token: string }>;
    createFluxerWebhook(
        channelId: string,
        name: string
    ): Promise<{ id: string; token: string }>;
    deleteDiscordWebhook(
        webhookId: string,
        webhookToken: string
    ): Promise<void>;
    deleteFluxerWebhook(webhookId: string, webhookToken: string): Promise<void>;
}
