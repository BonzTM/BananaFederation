// Stand-ins for Discord and Fluxer on loopback. They speak the part of the bot
// API that the bridge uses: gateway login, guilds, channels, webhooks and
// messages. They check nothing that only the real platforms can decide, such as
// permissions, rate limits and content rules.
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { createRequire } from 'node:module';

const load = createRequire(import.meta.url);
const { WebSocketServer } = createRequire(
    createRequire(load.resolve('discord.js')).resolve('@discordjs/ws')
)('ws');

const ADMINISTRATOR = '8';
const TEXT_CHANNEL = 0;
const OP = { dispatch: 0, heartbeat: 1, identify: 2, hello: 10, ack: 11 };
const NOW = () => new Date().toISOString();

let sequence = 0n;
/** Real snowflakes carry the time, and the bridge reads it. */
function snowflake() {
    const discordEpoch = 1420070400000n;
    sequence += 1n;
    return String(((BigInt(Date.now()) - discordEpoch) << 22n) | sequence);
}

function user(username, bot = false) {
    return {
        id: snowflake(),
        username,
        discriminator: '0',
        global_name: null,
        avatar: null,
        bot,
        flags: 0,
    };
}

/** A multipart send holds its fields as JSON in one part. */
function parseBody(type, raw) {
    if (!type?.startsWith('multipart/')) return raw ? JSON.parse(raw) : {};
    const part = /name="payload_json"[^]*?\r\n\r\n([^]*?)\r\n--/.exec(raw);
    return part ? JSON.parse(part[1]) : {};
}

async function readBody(request) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    return parseBody(
        request.headers['content-type'],
        Buffer.concat(chunks).toString('utf8')
    );
}

export class Platform {
    sockets = new Set();
    messages = new Map();
    webhooks = new Map();
    unknown = [];
    seq = 0;

    constructor(name) {
        this.name = name;
        this.bot = user(`${name}-bridge`, true);
        this.admin = user(`${name}-admin`);
        this.member = user(`${name}-member`);
        this.guildId = snowflake();
        this.channelId = snowflake();
        this.server = http.createServer((request, response) => {
            void this.answer(request, response);
        });
        const gateway = new WebSocketServer({ server: this.server });
        gateway.on('connection', (socket) => this.connect(socket));
    }

    async listen() {
        await new Promise((resolve) =>
            this.server.listen(0, '127.0.0.1', resolve)
        );
        this.origin = `http://127.0.0.1:${this.server.address().port}`;
    }

    close() {
        for (const socket of this.sockets) socket.terminate();
        this.server.closeAllConnections();
        this.server.close();
    }

    // --- Data ---

    channel() {
        return {
            id: this.channelId,
            type: TEXT_CHANNEL,
            guild_id: this.guildId,
            name: 'general',
            position: 0,
            permission_overwrites: [],
            nsfw: false,
            topic: null,
            parent_id: null,
        };
    }

    guildMember(account) {
        return {
            user: account,
            nick: null,
            roles: [],
            joined_at: NOW(),
            deaf: false,
            mute: false,
            flags: 0,
        };
    }

    guild() {
        const everyone = {
            id: this.guildId,
            name: '@everyone',
            // The member has no rights beyond reading and writing.
            permissions: '68608',
            position: 0,
            color: 0,
            hoist: false,
            managed: false,
            mentionable: false,
            flags: 0,
        };
        const botRole = {
            ...everyone,
            id: this.bot.id,
            name: 'bridge',
            permissions: ADMINISTRATOR,
            position: 1,
        };
        const bot = { ...this.guildMember(this.bot), roles: [botRole.id] };
        return {
            id: this.guildId,
            name: `${this.name} server`,
            icon: null,
            owner_id: this.admin.id,
            roles: [everyone, botRole],
            emojis: [],
            stickers: [],
            features: [],
            channels: [this.channel()],
            threads: [],
            members: [
                bot,
                this.guildMember(this.admin),
                this.guildMember(this.member),
            ],
            member_count: 3,
            presences: [],
            voice_states: [],
            stage_instances: [],
            guild_scheduled_events: [],
            joined_at: NOW(),
            large: false,
            unavailable: false,
            premium_tier: 0,
            preferred_locale: 'en-US',
        };
    }

    store(author, body, extra = {}) {
        const message = {
            id: snowflake(),
            channel_id: this.channelId,
            author,
            content: '',
            timestamp: NOW(),
            edited_timestamp: null,
            tts: false,
            mention_everyone: false,
            mentions: [],
            mention_roles: [],
            attachments: [],
            embeds: [],
            pinned: false,
            type: 0,
            flags: 0,
            ...body,
            ...extra,
        };
        this.messages.set(message.id, message);
        return message;
    }

    // --- What a person does ---

    say(author, content) {
        const message = this.store(author, { content });
        this.dispatch('MESSAGE_CREATE', {
            ...message,
            guild_id: this.guildId,
            member: { ...this.guildMember(author), user: undefined },
        });
        return message;
    }

    edit(message, content) {
        Object.assign(message, { content, edited_timestamp: NOW() });
        this.dispatch('MESSAGE_UPDATE', { ...message, guild_id: this.guildId });
    }

    remove(message) {
        this.messages.delete(message.id);
        this.dispatch('MESSAGE_DELETE', {
            id: message.id,
            channel_id: this.channelId,
            guild_id: this.guildId,
        });
    }

    // --- Gateway ---

    connect(socket) {
        this.sockets.add(socket);
        socket.on('close', () => this.sockets.delete(socket));
        socket.on('message', (raw) => this.receive(socket, JSON.parse(raw)));
        this.send(socket, OP.hello, { heartbeat_interval: 30_000 });
    }

    send(socket, op, d, t = null) {
        const s = op === OP.dispatch ? ++this.seq : null;
        socket.send(JSON.stringify({ op, d, s, t }));
    }

    dispatch(type, data) {
        for (const socket of this.sockets)
            this.send(socket, OP.dispatch, data, type);
    }

    receive(socket, { op }) {
        if (op === OP.heartbeat) this.send(socket, OP.ack, null);
        if (op !== OP.identify) return;
        const ready = {
            v: 10,
            user: this.bot,
            guilds: [{ id: this.guildId, unavailable: true }],
            session_id: randomBytes(8).toString('hex'),
            resume_gateway_url: this.origin.replace('http', 'ws'),
            application: { id: this.bot.id, flags: 0 },
        };
        this.send(socket, OP.dispatch, ready, 'READY');
        this.send(socket, OP.dispatch, this.guild(), 'GUILD_CREATE');
    }

    // --- REST ---

    async answer(request, response) {
        const { pathname, searchParams } = new URL(request.url, this.origin);
        const route = pathname.replace(/^\/v\d+/, '');
        const body = await readBody(request);
        const [status, data] = this.route(
            request.method,
            route,
            body,
            searchParams
        );
        if (data === undefined) return void response.writeHead(status).end();
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(data));
    }

    route(method, route, body, query) {
        const handlers = [
            [/^GET \/gateway\/bot$/, () => this.gateway()],
            [/^GET \/users\/@me$/, () => [200, this.bot]],
            [/^GET \/applications\/@me$/, () => [200, { id: this.bot.id }]],
            [/^GET \/guilds\/(\d+)$/, (id) => this.findGuild(id)],
            [/^GET \/guilds\/\d+\/channels$/, () => [200, [this.channel()]]],
            [/^GET \/guilds\/\d+\/roles$/, () => [200, this.guild().roles]],
            [/^GET \/guilds\/\d+\/(emojis|stickers)$/, () => [200, []]],
            [/^GET \/guilds\/\d+\/members\/(\w+)$/, (id) => this.find(id)],
            [/^GET \/channels\/(\d+)$/, (id) => this.findChannel(id)],
            [/^GET \/channels\/\d+\/messages$/, () => this.history(query)],
            [/^GET \/channels\/\d+\/messages\/(\d+)$/, (id) => this.read(id)],
            [/^POST \/channels\/\d+\/messages$/, () => this.reply(body)],
            [
                /^DELETE \/channels\/\d+\/messages\/(\d+)$/,
                (id) => this.drop(id),
            ],
            [/^POST \/channels\/\d+\/webhooks$/, () => this.createHook(body)],
            [/^GET \/(channels|guilds)\/\d+\/webhooks$/, () => this.hooks()],
            [/^GET \/webhooks\/(\d+)(\/\w+)?$/, (id) => this.hook(id)],
            [/^POST \/webhooks\/(\d+)\/\w+$/, (id) => this.post(id, body)],
            [
                /^PATCH \/webhooks\/\d+\/\w+\/messages\/(\d+)$/,
                (id) => this.change(id, body),
            ],
            [
                /^DELETE \/webhooks\/\d+\/\w+\/messages\/(\d+)$/,
                (id) => this.drop(id),
            ],
        ];
        for (const [pattern, handle] of handlers) {
            const match = pattern.exec(`${method} ${route}`);
            if (match) return handle(match[1]);
        }
        this.unknown.push(`${method} ${route.replace(/\d{6,}/g, ':id')}`);
        return [404, { code: 0, message: 'the stand-in has no such route' }];
    }

    gateway() {
        return [
            200,
            {
                url: this.origin.replace('http', 'ws'),
                shards: 1,
                session_start_limit: {
                    total: 1000,
                    remaining: 1000,
                    reset_after: 0,
                    max_concurrency: 1,
                },
            },
        ];
    }

    find(id) {
        const wanted = id === '@me' ? this.bot.id : id;
        const found = this.guild().members.find((m) => m.user.id === wanted);
        return found ? [200, found] : this.missing(10007, 'Unknown Member');
    }

    findGuild(id) {
        return id === this.guildId
            ? [200, this.guild()]
            : this.missing(10004, 'Unknown Guild');
    }

    findChannel(id) {
        return id === this.channelId
            ? [200, this.channel()]
            : this.missing(10003, 'Unknown Channel');
    }

    missing(code, message) {
        return [404, { code, message }];
    }

    /** Newest first. With after, the page holds the messages right behind it. */
    history(query) {
        const after = BigInt(query.get('after') ?? 0);
        const limit = Number(query.get('limit') ?? 50);
        const newer = [...this.messages.values()].filter(
            (message) => BigInt(message.id) > after
        );
        const page = after ? newer.slice(0, limit) : newer.slice(-limit);
        return [200, page.reverse()];
    }

    read(id) {
        const message = this.messages.get(id);
        return message
            ? [200, message]
            : this.missing(10008, 'Unknown Message');
    }

    reply(body) {
        return [200, this.store(this.bot, body)];
    }

    drop(id) {
        return this.messages.delete(id)
            ? [204]
            : this.missing(10008, 'Unknown Message');
    }

    createHook({ name }) {
        const hook = {
            id: snowflake(),
            type: 1,
            guild_id: this.guildId,
            channel_id: this.channelId,
            name,
            avatar: null,
            token: randomBytes(24).toString('hex'),
            application_id: this.bot.id,
            user: this.bot,
        };
        this.webhooks.set(hook.id, hook);
        return [200, hook];
    }

    hooks() {
        return [200, [...this.webhooks.values()]];
    }

    hook(id) {
        const hook = this.webhooks.get(id);
        return hook ? [200, hook] : this.missing(10015, 'Unknown Webhook');
    }

    post(id, { username, ...body }) {
        if (!this.webhooks.has(id)) return this.hook(id);
        const author = { ...user(username, true), id };
        const message = this.store(author, body, { webhook_id: id });
        this.dispatch('MESSAGE_CREATE', { ...message, guild_id: this.guildId });
        return [200, message];
    }

    change(id, body) {
        const message = this.messages.get(id);
        if (!message) return this.read(id);
        Object.assign(message, body, { edited_timestamp: NOW() });
        return [200, message];
    }
}
