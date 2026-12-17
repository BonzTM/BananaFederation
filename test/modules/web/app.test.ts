import { check } from '../../support/dashboard';

check(
    'POST /api/channel-links',
    { body: Buffer.from('{"private":'), parserError: 'entity.parse.failed' },
    400,
    { error: 'Malformed request body' }
);
check(
    'POST /api/guild-links',
    {
        body: Buffer.from(JSON.stringify('x'.repeat(102400))),
        parserError: 'entity.too.large',
    },
    413,
    { error: 'Request body too large' }
);
