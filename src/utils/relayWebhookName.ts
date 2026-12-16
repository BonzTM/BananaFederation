/** The receiving platform determines the webhook's source label. */
export function relayWebhookName(
    destination: 'discord' | 'fluxer',
    channelId: string
): string {
    if (destination !== 'discord' && destination !== 'fluxer')
        throw new Error('Unknown webhook destination');
    if (typeof channelId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(channelId))
        throw new Error('Invalid webhook channel');
    const source = destination === 'discord' ? 'Fluxer' : 'Discord';
    return `BananaFederation · ${source} bridge for ${channelId}`;
}
