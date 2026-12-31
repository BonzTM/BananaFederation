// A setting can have different contracts in the bridge and maintenance tools.
// Each sample pairs literal input with the observed result at that boundary.
// "unset" is the result with the named variable absent in the given context.
// Errors without an exit code throw.
// A lenient row has at least one reader that silently
// accepts malformed input or substitutes a default. Explicit empty forms of
// strict switches and limits are valid. Inactive readers are described below.
export type Reader =
    | 'env'
    | 'modules'
    | 'catchUp'
    | 'reviewDatabase'
    | 'historyRewrite'
    | 'archiveVerify';
type Value = string | number | boolean | null | undefined | ReadonlySet<string>;
export type Expected = Value | { error: string; exit?: number };
type Sample = readonly [string, Expected];
export interface Contract {
    reader: Reader;
    field: string;
    type: string;
    unset: Expected;
    samples: readonly Sample[];
    file?: boolean;
    lenient?: boolean;
    context?: NodeJS.ProcessEnv;
}
type Entry = Contract & { name: string };
const id = '123456789012345678';
const badIds = ['x', '1'.repeat(14), '1'.repeat(26)];
const url = 'https://fake.invalid';
const fake = 'fake-value';
const rejected = (name: string, reason: string) => ({
    exit: 1,
    error: name + ' ' + reason,
});
const invalidUrl = (name: string) =>
    rejected(name, 'must be an HTTP or HTTPS URL');
function numericSamples(name: string, unset: number): Sample[] {
    const port = name.endsWith('_PORT');
    const min = name.endsWith('_LIMIT') ? 0 : 1;
    const error = rejected(
        name,
        port
            ? 'must be a port from 1 to 65535'
            : `must be a whole number from ${min} to 9007199254740991`
    );
    return [
        [' 42 ', 42],
        ['+42', 42],
        ['0042', 42],
        [' +0042 ', 42],
        ['0x10', error],
        ['1.0', error],
        ['abc', error],
        ['-1', error],
        ['0', min ? error : 0],
        ['65536', port ? error : 65536],
        ['1.5', error],
        [' ', unset],
        ['Infinity', error],
        ['1e3', error],
    ];
}
const unchecked = (values: string[]): Sample[] => values.map((v) => [v, v]);
const failure = (error: string) => ({ error });

function bridge(
    name: string,
    type: string,
    unset: Expected,
    samples: Sample[],
    options: Partial<Contract> = {}
): Entry {
    return {
        name,
        reader: 'env',
        field: name.replace(/^BF_/, ''),
        type,
        unset,
        lenient: true,
        samples: [...samples, ['', unset]],
        ...options,
    };
}
function token(name: string) {
    return bridge(
        name,
        'token',
        {
            exit: 1,
            error: `Error: ${name} or ${name}_FILE is not set in the environment variables.`,
        },
        unchecked([fake, ' ']),
        { file: true }
    );
}
function number(name: string, unset: number) {
    return bridge(
        name,
        'number',
        unset,
        [['42', 42], ...numericSamples(name, unset)],
        { lenient: false }
    );
}
function flag(name: string) {
    const error = rejected(name, 'must be one of true, 1, yes, false, 0, no');
    return bridge(
        name,
        'boolean',
        false,
        [
            ['YES', true],
            ['1', true],
            ['TrUe', true],
            [
                ' true ',
                rejected(name, 'is invalid (remove surrounding spaces)'),
            ],
            ['maybe', error],
            ['0', false],
        ],
        {
            lenient: false,
            ...(name === 'BF_ENABLE_WEB_DASHBOARD'
                ? { context: { BF_SESSION_SECRET: fake } }
                : {}),
        }
    );
}
function text(name: string, unset: string, file = false) {
    return bridge(name, 'string', unset, unchecked([fake, ' ']), { file });
}
function endpoint(name: string) {
    return bridge(
        name,
        'URL',
        null,
        [
            [url + '/', url + '/'],
            ['bad url', invalidUrl(name)],
            ['/', invalidUrl(name)],
        ],
        { lenient: false }
    );
}
function healthToken(name: string) {
    const base = url + '/';
    return bridge(
        name,
        'health token',
        base,
        [
            [fake, base + fake],
            [' ', base + ' '],
        ],
        {
            field: name.slice(3).replace(/TOKEN$/, 'URL'),
            file: true,
            context: { [name.replace(/TOKEN$/, 'URL')]: base },
        }
    );
}
function identifier(name: string, unset: string | null) {
    return bridge(
        name,
        'ID',
        unset,
        [
            [id, id],
            ...badIds.map(
                (v): Sample => [
                    v,
                    rejected(name, 'must contain 15 to 25 digits'),
                ]
            ),
        ],
        { lenient: false }
    );
}
// env.ts loads .env first. Health tokens are observed through a URL with a
// trailing slash. Without that URL they do nothing. Empty Fluxer endpoints
// derive /api, /media, /static or /invite from the base when present.
// WEB_PUBLIC_URL follows WEB_PORT. Dashboard setup requires SESSION_SECRET.
const bridgeSettings: Entry[] = [
    bridge(
        'NODE_ENV',
        'mode',
        false,
        [
            ['production', true],
            ['PRODUCTION', false],
            ['unknown', false],
        ],
        { field: 'isProduction' }
    ),
    text('BF_CONFIG_PATH', './config/bananafederation'),
    bridge(
        'BF_COMMAND_PREFIX',
        'prefix',
        '!b ',
        unchecked(['!fake ', ' ', '?'])
    ),
    token('BF_FLUXER_TOKEN'),
    token('BF_DISCORD_TOKEN'),
    identifier('BF_FLUXER_APP_ID', ''),
    identifier('BF_DISCORD_APP_ID', ''),
    identifier('BF_DISCORD_OWNER_ID', null),
    identifier('BF_FLUXER_OWNER_ID', null),
    endpoint('BF_DISCORD_HEALTH_URL'),
    endpoint('BF_FLUXER_HEALTH_URL'),
    healthToken('BF_DISCORD_HEALTH_TOKEN'),
    healthToken('BF_FLUXER_HEALTH_TOKEN'),
    bridge(
        'BF_DB_DIALECT',
        'dialect',
        'postgres',
        [
            [
                'sqlite',
                rejected(
                    'BF_DB_DIALECT',
                    'SQLite is no longer supported. PostgreSQL is required. See docs/installation.md#from-sqlite'
                ),
            ],
            ['postgres', 'postgres'],
            ...['unknown', ' postgres '].map(
                (v): Sample => [
                    v,
                    rejected('BF_DB_DIALECT', 'must be postgres'),
                ]
            ),
        ],
        { lenient: false }
    ),
    text('BF_DB_NAME', 'bananafederation'),
    text('BF_DB_USER', 'bananafederation_user'),
    text('BF_DB_PASS', '', true),
    text('BF_DB_HOST', 'localhost'),
    number('BF_DB_PORT', 5432),
    number('BF_METRICS_PORT', 9091),
    number('BF_QUEUE_TTL_MS', 300000),
    number('BF_FLUXER_GUILD_CACHE_LIMIT', 0),
    number('BF_FLUXER_CHANNEL_CACHE_LIMIT', 0),
    flag('BF_DELETE_INVOCATION'),
    flag('BF_RELAY_TYPING'),
    flag('BF_DISABLE_MESSAGE_QUEUE'),
    bridge(
        'BF_FLUXER_AUTODISCOVERY_DOMAIN',
        'domain',
        null,
        [
            [url, url],
            ...['fake.invalid', 'bad domain'].map(
                (value): Sample => [
                    value,
                    rejected(
                        'BF_FLUXER_AUTODISCOVERY_DOMAIN',
                        'requires a scheme. Add http:// or https://, for example https://chat.example.com.'
                    ),
                ]
            ),
        ],
        { lenient: false, field: 'AUTODISCOVERY_FLUXER_DOMAIN' }
    ),
    endpoint('BF_FLUXER_BASE_URL'),
    endpoint('BF_FLUXER_API_URL'),
    endpoint('BF_FLUXER_MEDIA_URL'),
    endpoint('BF_FLUXER_STATIC_CDN_URL'),
    endpoint('BF_FLUXER_INVITE_URL'),
    flag('BF_ENABLE_WEB_DASHBOARD'),
    number('BF_WEB_PORT', 9092),
    bridge(
        'BF_WEB_PUBLIC_URL',
        'URL',
        'http://localhost:9092',
        [
            [url + '/', url],
            ['bad url/', invalidUrl('BF_WEB_PUBLIC_URL')],
            ['/', invalidUrl('BF_WEB_PUBLIC_URL')],
        ],
        { lenient: false }
    ),
    text('BF_SESSION_SECRET', ''),
    text('BF_DISCORD_CLIENT_SECRET', ''),
    text('BF_FLUXER_CLIENT_SECRET', ''),
    bridge('BF_WEB_TRUST_PROXY', 'boolean, integer or string', 1, [
        ['true', true],
        ['false', false],
        ['2', 2],
        ['-1', -1],
        ['0', 0],
        ['65536', 65536],
        ...unchecked(['TRUE', '1.5', 'unknown']),
    ]),
    bridge('GIT_COMMIT', 'hex', null, [
        ['ABC1234', 'abc1234'],
        ['xyz1234', null],
        ['abcdef', null],
        ['A'.repeat(40), 'a'.repeat(40)],
        ['a'.repeat(41), null],
    ]),
    bridge(
        'REPO_URL',
        'HTTPS',
        null,
        [
            [url + '/a/b.git', url + '/a/b'],
            ['bad url', null],
            ...unchecked([url + '/a/' + 'b'.repeat(489)]),
            [url + '/a/' + 'b'.repeat(490), null],
            ['http://fake.invalid/a/b', null],
        ],
        { context: { GIT_COMMIT: 'abc1234' } }
    ),
];

const sync = {
    BF_ADDON_NAME_SYNC: '1',
    BF_FLUXER_DB_HOST: 'fake.invalid',
    BF_FLUXER_DB_PASS: fake,
};
const archive = { BF_ADDON_ARCHIVE: '1', BF_ARCHIVE_DIR: '/fake' };
function addon(
    name: string,
    field: string,
    type: string,
    unset: Expected,
    samples: Sample[],
    context: NodeJS.ProcessEnv = {},
    lenient = false
): Entry {
    return {
        reader: 'modules',
        name,
        field,
        type,
        unset,
        samples: [...samples, ['', unset]],
        context,
        lenient,
    };
}
function strict(
    name: string,
    field: string,
    context: NodeJS.ProcessEnv = {},
    on = false
) {
    const padded = failure(name + ' is invalid (remove surrounding spaces)');
    const error = failure(name + ' must be one of true, 1, yes, false, 0, no');
    return addon(
        name,
        field,
        'boolean',
        on,
        [
            [' YeS ', padded],
            ['YeS', true],
            ['No', false],
            ['1', true],
            ['true', true],
            [' No ', padded],
            ['0', false],
            ['false', false],
            ['maybe', error],
        ],
        context
    );
}
function bounded(
    name: string,
    field: string,
    unset: number,
    min: number,
    max: number,
    scale = 1,
    context: NodeJS.ProcessEnv = {}
) {
    const port = field === 'fluxerDb.port';
    const error = failure(
        `${name} must be a ${port ? 'port' : 'whole number'} from ${min} to ${max}`
    );
    const bad: Sample[] = ['abc', '-1', '1.2', '1e2', String(max + 1)].map(
        (v) => [v, error]
    );
    return addon(
        name,
        field,
        'integer',
        unset * scale,
        [
            [' ', unset * scale],
            [' 02 ', 2 * scale],
            [' +002 ', 2 * scale],
            ['0x10', error],
            ['1.0', error],
            ['0', min ? error : 0],
            ['1', scale],
            [String(max), max * scale],
            ...bad,
        ],
        port ? sync : context
    );
}
const ids = Array.from({ length: 51 }, (_, i) => String(100000000000000 + i));
function list(
    name: string,
    field: string,
    limited: boolean,
    context: NodeJS.ProcessEnv = {}
) {
    const error = failure(
        name + ' accepts at most 50 Discord IDs of 15 to 25 digits'
    );
    const invalid: Sample[] = badIds.map((v) => [
        v,
        limited
            ? error
            : failure(name + ' must contain only IDs of 15 to 25 digits'),
    ]);
    const fifty = ids.slice(0, 50);
    return addon(
        name,
        field,
        'ID set',
        limited ? undefined : new Set<string>(),
        [
            [
                id + ', ' + id + ' ' + '1'.repeat(25),
                new Set([id, '1'.repeat(25)]),
            ],
            [[...fifty, ids[0]].join(','), new Set(fifty)],
            [ids.join(','), limited ? error : new Set(ids)],
            ...invalid,
        ],
        context
    );
}
const missingDb = failure(
    'BF_ADDON_NAME_SYNC needs BF_FLUXER_DB_HOST and BF_FLUXER_DB_PASS (or BF_FLUXER_DB_PASS_FILE)'
);
const missingDir = failure(
    'BF_ADDON_ARCHIVE needs BF_ARCHIVE_DIR set to an absolute path'
);
const resetError = failure(
    'BF_ADDONS_RESET_USER_ID must contain 15 to 25 digits'
);
const missingAfk = failure(
    'BF_ADDON_AFK_MOVER needs BF_AFK_CHANNEL_ID set to a Fluxer voice channel ID'
);
const afk = { BF_ADDON_AFK_MOVER: '1', BF_AFK_CHANNEL_ID: id };
const moduleSettings: Entry[] = [
    strict('BF_ADDONS_ENABLED', 'enabled'),
    strict('BF_ADDON_GUILD_SYNC', 'guildSync'),
    strict('BF_ADDON_HISTORY', 'history'),
    strict('BF_ADDON_IDENTITY', 'identity'),
    strict('BF_ADDON_ARCHIVE', 'archive', archive),
    strict('BF_ADDON_NAME_SYNC', 'nameSync', sync),
    strict('BF_ADDON_MESSAGE_OWNERSHIP', 'messageOwnership', {
        ...sync,
        BF_ADDON_IDENTITY: '1',
    }),
    strict('BF_ADDON_AFK_MOVER', 'afkMover', afk),
    addon(
        'BF_AFK_CHANNEL_ID',
        'afk.channelId',
        'ID',
        missingAfk,
        [
            [` ${id} `, id],
            ...badIds.map(
                (v): Sample => [
                    v,
                    failure('BF_AFK_CHANNEL_ID must contain 15 to 25 digits'),
                ]
            ),
        ],
        afk
    ),
    bounded('BF_AFK_TIMEOUT_MINUTES', 'afk.timeoutMs', 15, 1, 1440, 60000, afk),
    list('BF_AFK_EXCLUDE_CHANNELS', 'afk.excludedChannels', false, afk),
    strict('BF_AFK_DRY_RUN', 'afk.dryRun', afk, true),
    strict('BF_ADDONS_ALLOW_APPLY', 'allowApply'),
    addon(
        'BF_ADDONS_MODE',
        'initialMode',
        'mode',
        'dry-run',
        [
            [' READ-ONLY ', 'read-only'],
            ['dry-run', 'dry-run'],
            [
                'unknown',
                failure('BF_ADDONS_MODE must be one of read-only, dry-run'),
            ],
            [
                'apply',
                failure(
                    'BF_ADDONS_MODE=apply is not accepted from the environment. Set BF_ADDONS_ALLOW_APPLY=true, then switch apply on per server with the sync command.'
                ),
            ],
        ],
        { BF_ADDONS_ALLOW_APPLY: 'true' }
    ),
    list('BF_ADDONS_EXCLUDE_CHANNELS', 'excludedChannels', false),
    list('BF_ARCHIVE_RECONCILE_CHANNELS', 'archiveReviewChannels', true),
    addon('BF_ADDONS_RESET_USER_ID', 'resetUserId', 'ID', undefined, [
        [` ${id} `, id],
        ...unchecked(['1'.repeat(15), '1'.repeat(25)]),
        ...badIds.map((v): Sample => [v, resetError]),
    ]),
    bounded('BF_HISTORY_INLINE_MAX', 'historyInlineMax', 0, 0, 10000000),
    bounded(
        'BF_HISTORY_SEND_INTERVAL_MS',
        'historySendIntervalMs',
        1050,
        0,
        60000
    ),
    addon(
        'BF_ARCHIVE_DIR',
        'archiveDir',
        'absolute path',
        missingDir,
        [
            [' /fake ', '/fake'],
            ['relative', missingDir],
        ],
        archive
    ),
    bounded('BF_ARCHIVE_MIN_FREE_GB', 'archiveMinFreeGb', 20, 0, 100000),
    addon(
        'BF_FLUXER_DB_HOST',
        'fluxerDb.host',
        'host',
        missingDb,
        [
            [' other.invalid ', 'other.invalid'],
            [' ', missingDb],
            ['bad host', 'bad host'],
        ],
        sync,
        true
    ),
    bounded('BF_FLUXER_DB_PORT', 'fluxerDb.port', 5432, 1, 65535),
    addon(
        'BF_FLUXER_DB_NAME',
        'fluxerDb.database',
        'string',
        'fluxer',
        [
            [' db ', 'db'],
            [' ', 'fluxer'],
        ],
        sync,
        true
    ),
    addon(
        'BF_FLUXER_DB_USER',
        'fluxerDb.user',
        'string',
        'bananafederation_bridge',
        [
            [' user ', 'user'],
            [' ', 'bananafederation_bridge'],
        ],
        sync,
        true
    ),
    {
        ...addon(
            'BF_FLUXER_DB_PASS',
            'fluxerDb.password',
            'password',
            missingDb,
            unchecked([' fake ', ' ']),
            sync,
            true
        ),
        file: true,
    },
    ...[
        strict('BF_RELAY_CATCH_UP', 'enabled', {}, true),
        bounded(
            'BF_RELAY_CATCH_UP_MAX_AGE_HOURS',
            'maxAgeMs',
            24,
            1,
            168,
            3600000
        ),
        bounded('BF_RELAY_CATCH_UP_MAX_MESSAGES', 'maxMessages', 100, 1, 100),
    ].map((entry): Entry => ({ ...entry, reader: 'catchUp' })),
];

const dialectError = failure('Invalid database dialect');
const portError = failure('Invalid port');
const archiveError = {
    error: 'Archive inspection incomplete. Check the read-only snapshot, database settings and optional --prefix ab.',
    exit: 1,
};
function tool(
    reader: Reader,
    name: string,
    field: string,
    type: string,
    unset: Expected,
    samples: Sample[],
    lenient = false
): Entry {
    return {
        reader,
        name,
        field,
        type,
        unset,
        samples,
        lenient,
        file: reader === 'historyRewrite' || name === 'BF_DB_PASS',
    };
}
const reviewSettings: Entry[] = [
    tool('reviewDatabase', 'BF_DB_DIALECT', 'dialect', 'dialect', 'postgres', [
        ['sqlite', dialectError],
        ['postgres', 'postgres'],
        ['', 'postgres'],
        ['unknown', dialectError],
    ]),
    tool(
        'reviewDatabase',
        'BF_DB_PORT',
        'BF_DB_PORT',
        'integer',
        5432,
        [
            ['1', 1],
            ['65535', 65535],
            [' ', 5432],
            [' +0042 ', 42],
            ['0x10', portError],
            ['1.0', portError],
            ['1e3', portError],
            ['', portError],
            ['abc', portError],
            ['-1', portError],
            ['0', portError],
            ['1.5', portError],
            ['65536', portError],
        ],
        false
    ),
    ...['BF_DB_NAME', 'BF_DB_USER', 'BF_DB_PASS', 'BF_DB_HOST'].map((name) => {
        const missing = failure('Missing database setting');
        return tool(
            'reviewDatabase',
            name,
            name,
            'string',
            missing,
            [
                ['', missing],
                [' ', missing],
                [' fake ', ' fake '],
            ],
            true
        );
    }),
    tool(
        'archiveVerify',
        'BF_ARCHIVE_DIR',
        'root',
        'path',
        archiveError,
        [['', archiveError], ...unchecked(['/fake', 'relative', ' '])],
        true
    ),
    tool('archiveVerify', 'BF_DB_DIALECT', 'dialect', 'dialect', 'postgres', [
        ['postgres', 'postgres'],
        ['sqlite', archiveError],
        ['unknown', archiveError],
        ['', 'postgres'],
    ]),
];
function rewrite(name: string): Entry {
    const missing = { error: name + ' is not set', exit: 1 };
    if (name.endsWith('_PORT'))
        return tool(
            'historyRewrite',
            name,
            name,
            'number',
            5432,
            [['', missing], ['123', 123], ...numericSamples(name, 5432)],
            false
        );
    if (name === 'BF_FLUXER_APP_ID') {
        const invalid: Sample[] = ['x', '-1', '1.2', '1'.repeat(21)].map(
            (v) => [v, { exit: 1, error: 'Not a snowflake: ' + v }]
        );
        return tool('historyRewrite', name, name, 'uint64', missing, [
            ['', missing],
            ...unchecked([id, '0', '1', '18446744073709551615']),
            ...invalid,
            [
                '18446744073709551616',
                { exit: 1, error: 'Out of range: 18446744073709551616' },
            ],
        ]);
    }
    return tool(
        'historyRewrite',
        name,
        name,
        'string',
        missing,
        [['', missing], ...unchecked([' fake ', ' '])],
        true
    );
}
// Both databases are required. Only --buckets skips the Fluxer app ID.
const rewriteSettings = [
    rewrite('BF_FLUXER_APP_ID'),
    ...['BF_DB', 'BF_FLUXER_DB'].flatMap((prefix) =>
        ['HOST', 'NAME', 'USER', 'PASS', 'PORT'].map((key) =>
            rewrite(prefix + '_' + key)
        )
    ),
];

// Reader names below resolve to files under src/. Only env.ts loads the bridge settings.
const sources: Record<Reader, string[]> = {
    env: ['core/config/env.ts'],
    modules: [
        'core/config/modules.ts',
        'wiring/moduleRuntime.ts',
        'wiring/bootstrap.ts',
    ],
    catchUp: [
        'core/config/catchUp.ts',
        'modules/relay/catchUp/runtime.ts',
        'wiring/moduleRuntime.ts',
        'wiring/bootstrap.ts',
    ],
    reviewDatabase: [
        'tools/reviewDatabase.ts',
        'tools/queueReview.ts',
        'tools/archiveVerify.ts',
    ],
    archiveVerify: ['tools/archiveVerify.ts'],
    historyRewrite: ['tools/historyRewrite.ts'],
};
export interface Setting {
    files: Set<string>;
    name: string;
    contracts: Contract[];
    lenient: boolean;
    fileFor?: string;
}
function fileContract(name: string, c: Contract): Contract {
    const reader = c.reader === 'modules' ? 'env' : c.reader;
    const port = name.endsWith('_PORT');
    const direct = port ? 456 : '1234';
    const value = port ? 123 : name === 'BF_FLUXER_APP_ID' ? id : 'fake-file';
    const missing =
        reader === 'reviewDatabase'
            ? failure('ENOENT')
            : {
                  exit: 1,
                  error:
                      reader === 'historyRewrite'
                          ? 'ENOENT'
                          : `Could not read ${name}_FILE at "missing": not found.`,
              };
    return {
        reader,
        field: c.field,
        type: 'path',
        context: { [name]: String(direct) },
        unset: direct,
        lenient: !port,
        samples: [
            ['', direct],
            ['missing', missing],
            ['file', value],
        ],
    };
}
// A blank path behaves like an absent path. File contents replace the direct
// value after trimming. The corresponding reader decides how to handle blanks.
function inventory(entries: Entry[]): Setting[] {
    const rows = new Map<string, Setting>();
    function add(name: string, contract: Contract, fileFor?: string) {
        const row: Setting = rows.get(name) ?? {
            name,
            files: new Set(
                name === 'BF_COMMAND_PREFIX'
                    ? ['core/commands/commandPrefix.ts']
                    : []
            ),
            contracts: [],
            lenient: false,
            fileFor,
        };
        for (const file of sources[contract.reader]) {
            row.files.add(file);
        }
        if (name === 'BF_FLUXER_DB_PASS') row.files.add('core/config/env.ts');
        row.contracts.push(contract);
        row.lenient ||= !!contract.lenient;
        rows.set(name, row);
    }
    for (const { name, ...contract } of entries) {
        add(name, contract);
        if (contract.file)
            add(name + '_FILE', fileContract(name, contract), name);
    }
    return [...rows.values()];
}
export const settings = inventory([
    ...bridgeSettings,
    ...moduleSettings,
    ...reviewSettings,
    ...rewriteSettings,
]);
