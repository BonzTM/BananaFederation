import { TABLES as T } from '../addons/db/schema';

// Both review and recovery need the guild links for this exact pair.
// A historical target may be an archive thread. Use the saved deliveries
// to check for a matching destination once per job.
export const HISTORY_ROUTE_LINKS = `SELECT DISTINCT j."guildLinkId"
    FROM ${T.historyJobs} j WHERE j."discordId"=$channel
    AND EXISTS (SELECT 1 FROM ${T.historyMessages} h
        WHERE h."jobId"=j.id AND h."fluxerTargetId"=$target)`;
