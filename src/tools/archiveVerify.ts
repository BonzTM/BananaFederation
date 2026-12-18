import { archiveSettings } from '../core/config/config';
import { environment } from '../core/config/source';
import { openReviewDatabase } from './reviewDatabase';
import { ArchiveAuditStore } from '../modules/archive';
import { auditPrefix, verifyArchive } from '../modules/archive';

async function run(args: string[]) {
    const prefix = auditPrefix(args);
    const env = environment();
    const settings = archiveSettings.safeParse(env);
    if (!settings.success) throw new Error('Archive settings required');
    const root = settings.data.BF_ARCHIVE_DIR;
    const db = openReviewDatabase(env);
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
