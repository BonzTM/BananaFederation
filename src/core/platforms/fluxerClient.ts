import { Client, type ClientOptions } from '@fluxerjs/core';
/** the Fluxer REST request limit, long enough for a 50 MiB upload. */
export const FLUXER_REST_TIMEOUT_MS = 120_000;

export async function connectFluxerClient(
    clientOptions: ClientOptions,
    autodiscoveryDomain: string | null,
    token: string,
    registerEvents: (client: Client) => void
): Promise<Client> {
    const client = autodiscoveryDomain
        ? await Client.fromDiscovery(autodiscoveryDomain, clientOptions)
        : new Client(clientOptions);

    console.log();

    registerEvents(client);
    await client.login(token);

    return client;
}
