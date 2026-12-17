import { openReviewDatabase } from './reviewDatabase';
import { ArchiveAuditStore } from '../modules/archive';
import { auditPrefix, verifyArchive } from '../modules/archive';

async function run(args: string[]) {
    const prefix = auditPrefix(args);
    const root = process.env.BF_ARCHIVE_DIR;
    if (!root || process.env.BF_DB_DIALECT !== 'postgres')
        throw new Error('Archive settings required');
    const db = openReviewDatabase(process.env);
    try {
        const report = await verifyArchive(
            root,
            new ArchiveAuditStore(db),
            prefix
        );
        console.log(JSON.stringify(report));
        if (!report.ok) process.exitCode = 2;
    } finally {
        await db.close();
    }
}

if (require.main === module) {
    run(process.argv.slice(2)).catch(() => {
        console.error(
            'Archive inspection incomplete. Check the read-only snapshot, database settings and optional --prefix ab.'
        );
        process.exitCode = 1;
    });
}
