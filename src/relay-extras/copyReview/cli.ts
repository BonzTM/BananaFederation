import { openReviewDatabase } from '../../db/review';
import { fluxerReader, fluxerPageReader } from './client';
import { scanArguments, scanDestination } from './scan';
import { report } from './report';
import { inventory } from './store';
import { argumentsForReview } from './types';

async function review(args: string[]) {
    const { scope, fetchCopies } = argumentsForReview(args);
    const read = fetchCopies ? fluxerReader(process.env) : undefined;
    const db = openReviewDatabase(process.env);
    const page = await inventory(
        db,
        scope,
        fetchCopies ? 'comparison' : 'metadata'
    ).finally(() => db.close());
    return report(scope, page, read);
}

async function scan(args: string[]) {
    const { scope, before } = scanArguments(args);
    const read = fluxerPageReader(process.env);
    const db = openReviewDatabase(process.env);
    return scanDestination(db, scope, before, read).finally(() => db.close());
}

async function run(args: string[]) {
    if (process.env.BF_DB_DIALECT !== 'postgres')
        throw new Error('PostgreSQL required');
    const result =
        args[0] === 'scan' ? await scan(args.slice(1)) : await review(args);
    console.log(JSON.stringify(result));
    if (!result.complete) process.exitCode = 1;
    else if (
        result.findings ||
        (result.mode === 'compare' && !result.entries.length)
    )
        process.exitCode = 2;
}

if (require.main === module) {
    run(process.argv.slice(2)).catch(() => {
        console.error(
            'Copy review incomplete. Check the snapshot, exact route and settings. Expected SCOPE DISCORD_ID FLUXER_ID [--after DISCORD_MESSAGE_ID] [--fetch] or scan SCOPE DISCORD_ID FLUXER_ID [--before FLUXER_MESSAGE_ID] --fetch.'
        );
        process.exitCode = 1;
    });
}
