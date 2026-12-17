export class StoreDataError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'StoreDataError';
    }
}

export type Row = Record<string, unknown>;

export function oneOf<T extends string>(
    values: readonly T[],
    value: unknown,
    field: string
): T {
    const match = values.find((candidate) => candidate === value);
    if (match === undefined) {
        throw new StoreDataError(`${field} has an unknown value`);
    }
    return match;
}

export function int(value: unknown, field: string): number {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
        throw new StoreDataError(`${field} is not an integer`);
    }
    return value;
}

export function optionalId(value: unknown, field: string): string | null {
    if (value === null) return null;
    if (typeof value !== 'string')
        throw new StoreDataError(`${field} is not a string`);
    return value;
}
