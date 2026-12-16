import { openReviewDatabase } from '../db/review';
import {
    queuePreflight,
    reviewCursor,
    reviewPage,
    reviewThreads,
} from './queueReview';

async function run(args: string[]) {
    const preflight = args.length === 1 && args[0] === '--preflight';
    const threads = args[0] === '--threads';
    const after = preflight
        ? null
        : reviewCursor(threads ? args.slice(1) : args);
    const db = openReviewDatabase(process.env);
    try {
        if (preflight) {
            const result = await queuePreflight(db);
            console.log(JSON.stringify(result));
            if (result.duplicates) process.exitCode = 2;
        } else {
            const inspect = threads ? reviewThreads : reviewPage;
            console.log(JSON.stringify(await inspect(db, after)));
        }
    } finally {
        await db.close();
    }
}

if (require.main === module) {
    run(process.argv.slice(2)).catch(() => {
        console.error(
            'Queue inspection failed. Check read-only access, schema and arguments [--preflight | [--threads] [--after UUID]].'
        );
        process.exitCode = 1;
    });
}
