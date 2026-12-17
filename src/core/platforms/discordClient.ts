import { Client, type ClientOptions } from 'discord.js';

export async function connectDiscordClient(
    clientOptions: ClientOptions,
    token: string,
    registerEvents: (client: Client) => void
): Promise<Client> {
    const client = new Client(clientOptions);
    registerEvents(client);
    await client.login(token);

    return client;
}
