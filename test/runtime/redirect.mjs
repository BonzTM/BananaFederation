// Loaded before the bridge. discord.js has no setting for its address, so this
// points its REST client at the stand-in. The bridge itself is unchanged.
import { createRequire } from 'node:module';
import path from 'node:path';

const app = createRequire(path.join(process.env.VERIFY_APP, 'package.json'));
const load = createRequire(app.resolve('discord.js'));
const { DefaultRestOptions } = load('@discordjs/rest');
DefaultRestOptions.api = process.env.VERIFY_DISCORD_API;
DefaultRestOptions.cdn = process.env.VERIFY_DISCORD_API;
