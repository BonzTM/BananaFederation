import { RELAY_PERMISSIONS } from '../../../core/platforms/permissions';
import type StatsService from '../stats/StatsService';
import type { DbStatsService } from '../DbStatsService';
import { formatDuration } from './duration';
import { getHeapUsageMB } from '../../../core/util/memory';

export async function collectStats(
    discordStatsService: StatsService<unknown>,
    fluxerStatsService: StatsService<unknown>
) {
    const fluxerGuildCount = fluxerStatsService.getGuildCount();
    const discordGuildCount = discordStatsService.getGuildCount();
    const fluxerUserCount = fluxerStatsService.getUserCount();
    const discordUserCount = discordStatsService.getUserCount();
    const discordPing = await discordStatsService.getPing();
    const fluxerPing = await fluxerStatsService.getPing();
    const readableUptime = formatDuration(process.uptime());
    const usedHeap = getHeapUsageMB();

    return {
        fluxerGuildCount,
        discordGuildCount,
        fluxerUserCount,
        discordUserCount,
        discordPing,
        fluxerPing,
        readableUptime,
        usedHeap,
    };
}

export function reportLinks(
    FLUXER_APP_ID: string,
    DISCORD_APP_ID: string,
    GIT_COMMIT: string | null,
    REPO_URL: string | null,
    generateFluxerBotInviteLink: (id: string, permissions: string) => string,
    generateDiscordBotInviteLink: (id: string, permissions: string) => string
) {
    const perms = RELAY_PERMISSIONS;
    const inviteValue = `[Fluxer](${generateFluxerBotInviteLink(FLUXER_APP_ID, perms)}) | [Discord](${generateDiscordBotInviteLink(DISCORD_APP_ID, perms)})`;

    const buildValue = GIT_COMMIT
        ? REPO_URL
            ? `[\`${GIT_COMMIT.slice(0, 7)}\`](${REPO_URL}/commit/${GIT_COMMIT})`
            : `\`${GIT_COMMIT.slice(0, 7)}\``
        : 'N/A';

    return { inviteValue, buildValue };
}

type Stats = Awaited<ReturnType<typeof collectStats>>;
function audienceFields({
    fluxerGuildCount,
    discordGuildCount,
    fluxerUserCount,
    discordUserCount,
}: Stats) {
    return [
        {
            name: 'Fluxer Guilds',
            value: `${isNaN(fluxerGuildCount) ? 'N/A' : fluxerGuildCount}`,
            inline: true,
        },
        {
            name: 'Discord Guilds',
            value: `${isNaN(discordGuildCount) ? 'N/A' : discordGuildCount}`,
            inline: true,
        },
        {
            name: 'Fluxer Users',
            value: `${isNaN(fluxerUserCount) ? 'N/A' : fluxerUserCount}`,
            inline: true,
        },
        {
            name: 'Discord Users',
            value: `${isNaN(discordUserCount) ? 'N/A' : discordUserCount}`,
            inline: true,
        },
    ];
}

export function statsFields(
    stats: Stats,
    dbStats: Awaited<ReturnType<DbStatsService['getStats']>>,
    { inviteValue, buildValue }: ReturnType<typeof reportLinks>
) {
    const { discordPing, fluxerPing, readableUptime, usedHeap } = stats;
    return [
        ...audienceFields(stats),
        {
            name: 'Channel Links',
            value: `${dbStats.channelLinksCount}`,
            inline: true,
        },
        {
            name: 'Message Links',
            value: `${dbStats.messageLinksCount}`,
            inline: true,
        },
        {
            name: 'Latency',
            value: `Discord: ${isNaN(discordPing) ? 'N/A' : `${discordPing}ms`} | Fluxer: ${isNaN(fluxerPing) ? 'Not Yet Supported' : `${fluxerPing}ms`}`,
            inline: false,
        },
        { name: 'Uptime', value: readableUptime, inline: true },
        {
            name: 'Memory Usage',
            value: `${usedHeap} MB`,
            inline: true,
        },
        { name: 'Build', value: buildValue, inline: true },
        { name: 'Invite', value: inviteValue, inline: false },
    ];
}
