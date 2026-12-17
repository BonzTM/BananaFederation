import { environment } from '../core/config/source';
import { openReviewDatabase } from './reviewDatabase';
import {
    migrationPreflight,
    reviewCursor,
    reviewPage,
    reviewThreads,
} from '../modules/relay';

async function run(args: string[]) {
    const preflight = args.length === 1 && args[0] === '--preflight';
    const threads = args[0] === '--threads';
    const after = preflight
        ? null
        : reviewCursor(threads ? args.slice(1) : args);
    const db = openReviewDatabase(environment());
    try {
        if (preflight) {
            const result = await migrationPreflight(db);
            console.log(result.report);
            if (result.blocked) process.exitCode = 2;
        } else {
            const inspect = threads ? reviewThreads : reviewPage;
            console.log(JSON.stringify(await inspect(db, after)));
        }
    } finally {
        await db.close();
    }
}

function inspectionReason(error: unknown): string {
    if (!(error instanceof Error)) return 'Unknown error';
    const name = error.constructor.name;
    const kind = /^[A-Za-z]{1,64}Error$/.test(name) ? name : 'Error';
    const source =
        'parent' in error && error.parent instanceof Error
            ? error.parent
            : error;
    const code = 'code' in source ? source.code : undefined;
    return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code)
        ? `${kind} (${code})`
        : kind;
}

if (require.main === module) {
    run(process.argv.slice(2)).catch((error: unknown) => {
        console.error(
            'Queue inspection failed. Check read-only access, schema and arguments [--preflight | [--threads] [--after UUID]].',
            inspectionReason(error)
        );
        process.exitCode = 1;
    });
}
