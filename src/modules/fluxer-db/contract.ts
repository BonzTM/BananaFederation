// Fluxer fluxer-release@2026.1130.3209, fluxer_api/src/api/Config.ts buildAPIConfigFromMaster defaults
// to fluxer_kv. The bridge requires the public schema. Column types and key:
// fluxer_api/src/api/database/PostgresKvQueryExecutor.ts ensurePostgresKvSchemaOnce.
export const STORAGE = {
    relation: 'public.fluxer_kv',
    columns: {
        table_name: 'text',
        partition_key: 'text',
        row_key: 'text',
        row_data: 'jsonb',
        expires_at: 'timestamp with time zone',
        updated_at: 'timestamp with time zone',
        sort_id: 'bigint',
    },
    primaryKey: 'PRIMARY KEY (table_name, row_key)',
} as const;

// fluxer-api@2026.1218.161315, fluxer_api/src/api/Tables.ts:804-889,
// 949-974, 1004-1007 and 1418. ID moves leave these records behind.
export const UNMOVED_MESSAGE_TABLES = [
    'replies_by_referenced_message',
    'message_reaction_counts',
    'message_reaction_count_state',
    'message_reaction_emojis',
    'message_poll_votes',
    'message_poll_vote_counts',
    'message_poll_state',
    'poll_votes_by_user',
    'poll_expiries',
    'saved_message_items',
    'mention_fanouts',
    'mention_fanout_audience',
    'favorite_items',
] as const;

// Bridge-owned version of deploy/fluxer-bridge.sql storage_contract.
export const MIN_INSTALLER_VERSION = 2;

// Fluxer fluxer_api/src/api/Tables.ts symbols below define each ordered key
// and reference the row columns. Keys are row fields too. Remaining fields
// pass through unchanged.
export const PRIMARY_KEYS = {
    users: ['user_id'],
    guild_members: ['guild_id', 'user_id'],
    // Channels
    channels: ['channel_id', 'soft_deleted'],
    // ChannelState
    channel_state: ['channel_id'],
    // ChannelMessageBuckets
    channel_message_buckets: ['channel_id', 'bucket'],
    // ChannelEmptyBuckets
    channel_empty_buckets: ['channel_id', 'bucket'],
    // Messages
    messages: ['channel_id', 'bucket', 'message_id'],
    // MessageReactions
    message_reactions: [
        'channel_id',
        'bucket',
        'message_id',
        'emoji_id',
        'emoji_name',
        'user_id',
    ],
    // ChannelPins
    channel_pins: ['channel_id', 'pinned_timestamp', 'message_id'],
    // AttachmentLookup
    attachment_lookup: ['channel_id', 'attachment_id', 'filename'],
    // MessagesByAuthorV2
    messages_by_author_id_v2: ['author_id', 'message_id'],
    // ReadStates
    read_states: ['user_id', 'channel_id'],
    // ThreadState
    thread_state: ['thread_id'],
    // ThreadStats
    thread_stats: ['thread_id'],
    // ThreadsByParent
    threads_by_parent: ['parent_id', 'thread_id'],
    // ActiveThreadsByGuild
    active_threads_by_guild: ['guild_id', 'thread_id'],
    // ArchivedThreadsByParent
    archived_threads_by_parent: [
        'parent_id',
        'is_private',
        'archive_timestamp',
        'thread_id',
    ],
    // ThreadMembers
    thread_members: ['thread_id', 'user_id'],
    // ThreadMembersByUser
    thread_members_by_user: [
        'user_id',
        'guild_id',
        'parent_id',
        'is_private',
        'thread_id',
    ],
    // AttachmentDecayById uses ATTACHMENT_DECAY_COLUMNS from
    // fluxer_api/src/api/types/AttachmentDecayTypes.ts.
    attachment_decay_by_id: ['attachment_id'],
    // AttachmentDecayByExpiry
    attachment_decay_by_expiry: [
        'expiry_bucket',
        'expires_at',
        'attachment_id',
    ],
    // Webhooks
    webhooks: ['webhook_id', 'webhook_token'],
    // GuildThreadState
    guild_thread_state: ['guild_id'],
    // UserGuildSettings
    user_guild_settings: ['user_id', 'guild_id'],
} as const;

// Additional row fields used by the bridge, from the same table symbols.
// fluxer_api/src/api/database/types/MessageTypes.ts MessageReference and MessageAttachment.
// messages.message_reference uses type, guild_id, channel_id and message_id.
// attachments use attachment_id and filename. Embeds are rewritten as JSON.
export const OTHER_FIELDS = {
    users: ['bot', 'system'],
    webhooks: ['guild_id', 'creator_id'],
    channels: ['guild_id', 'owner_id', 'type', 'last_message_id', 'indexed_at'],
    channel_state: [
        'created_bucket',
        'has_messages',
        'last_message_id',
        'last_message_bucket',
    ],
    channel_message_buckets: ['updated_at'],
    messages: [
        'author_id',
        'webhook_id',
        'webhook_name',
        'webhook_avatar_hash',
        'content',
        'embeds',
        'attachments',
        'edited_timestamp',
        'has_reaction',
        'message_reference',
    ],
    message_reactions: ['emoji_animated', 'created_at'],
    attachment_lookup: ['message_id'],
    messages_by_author_id_v2: ['channel_id'],
    read_states: ['message_id'],
    thread_state: ['guild_id', 'parent_id'],
    attachment_decay_by_id: ['channel_id', 'message_id'],
    attachment_decay_by_expiry: ['channel_id', 'message_id'],
    guild_thread_state: ['search_backfilled_at'],
    user_guild_settings: ['channel_overrides'],
} as const satisfies Partial<
    Record<keyof typeof PRIMARY_KEYS, readonly string[]>
>;

export const messageLayout = {
    users: [...PRIMARY_KEYS.users, ...OTHER_FIELDS.users],
    guild_members: PRIMARY_KEYS.guild_members,
    webhooks: [...PRIMARY_KEYS.webhooks, ...OTHER_FIELDS.webhooks],
    channels: [...PRIMARY_KEYS.channels, 'guild_id'],
    messages: [...PRIMARY_KEYS.messages, ...OTHER_FIELDS.messages.slice(0, 4)],
    messages_by_author_id_v2: [
        ...PRIMARY_KEYS.messages_by_author_id_v2,
        ...OTHER_FIELDS.messages_by_author_id_v2,
    ],
};

export const ownershipLayout = {
    ...messageLayout,
    channels: [...messageLayout.channels, 'owner_id', 'type', 'parent_id'],
};

export const ROTATION_INSTALLER_VERSION = 3;
export const rotationLayout = {
    webhooks: [
        ...PRIMARY_KEYS.webhooks,
        'type',
        'guild_id',
        'channel_id',
        'creator_id',
    ],
    channels: [...PRIMARY_KEYS.channels, 'guild_id'],
};
