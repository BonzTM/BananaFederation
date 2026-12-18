import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
    STORAGE,
    MIN_INSTALLER_VERSION,
    messageLayout,
    ownershipLayout,
} from './contract';
import type { FluxerDb } from './pool';

const layout = z.object({
    column_types: z.record(z.string(), z.string()).nullable(),
    primary_key: z.string().nullable(),
});

export function layoutDifference(input: unknown): string | null {
    const result = layout.safeParse(input);
    if (!result.success) return 'invalid storage metadata';
    const { column_types: columns, primary_key: key } = result.data;
    if (!columns) return `missing relation or columns for ${STORAGE.relation}`;
    const names = Object.keys(columns);
    for (const [name, type] of Object.entries(STORAGE.columns)) {
        if (!names.includes(name)) return `missing column ${name}`;
        if (columns[name] !== type)
            return `column ${name} has type ${columns[name]}, expected ${type}`;
    }
    const extra = names.find(
        (name) => !Object.keys(STORAGE.columns).includes(name)
    );
    if (extra) return `unexpected column ${extra}`;
    if (key !== STORAGE.primaryKey)
        return `different primary key (${key ?? 'none'}), expected ${STORAGE.primaryKey}`;
    return null;
}

function outdated(version: number | string, required: number): string {
    return `Fluxer installer version ${version}, required ${required}. Re-run deploy/fluxer-bridge.sql.`;
}

export async function storageProblem(
    db: Pick<FluxerDb, 'rows'>,
    ownership = true,
    threads = false
): Promise<string | null> {
    const required = ownership ? MIN_INSTALLER_VERSION : 1;
    let rows;
    try {
        rows = await db.rows<{
            installer_version: unknown;
            ownership_layout: unknown;
        }>(
            ownership
                ? 'SELECT * FROM bananafederation.storage_contract()'
                : 'SELECT installer_version, column_types, primary_key FROM bananafederation.storage_contract()',
            []
        );
    } catch (error) {
        const cause = (error as { parent?: unknown })?.parent ?? error;
        if (
            z.object({ code: z.enum(['42883', '3F000']) }).safeParse(cause)
                .success
        )
            return outdated('unknown (storage_contract missing)', required);
        throw error;
    }
    const version = rows[0]?.installer_version;
    if (
        rows.length !== 1 ||
        typeof version !== 'number' ||
        !Number.isSafeInteger(version)
    )
        return outdated('unknown (invalid response)', required);
    if (version < required) return outdated(version, required);
    const difference = layoutDifference(rows[0]);
    if (
        ownership &&
        !difference &&
        !isDeepStrictEqual(rows[0].ownership_layout, ownershipLayout) &&
        (threads || !isDeepStrictEqual(rows[0].ownership_layout, messageLayout))
    )
        return 'Fluxer ownership layout mismatch. Re-run deploy/fluxer-bridge.sql.';
    return difference
        ? `Fluxer's storage changed (${difference}). The bridge will not write to it until the bridge is updated.`
        : null;
}
