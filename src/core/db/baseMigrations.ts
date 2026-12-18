import type { QueryInterface } from 'sequelize';
import { Umzug, type GlobInputMigrations } from 'umzug';

export function baseMigrations(
    directory: string,
    extension: string
): GlobInputMigrations<QueryInterface> {
    return {
        glob: ['*' + extension, { cwd: directory, ignore: '*.d.ts' }],
        resolve: (params) =>
            Umzug.defaultResolver({
                ...params,
                name: params.name.replace(/\.ts$/, '.js'),
            }),
    };
}
