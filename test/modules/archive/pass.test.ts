import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
    archivePass,
    type ArchiveParts,
} from '../../../src/modules/archive/module';
import type { ChannelProgress } from '../../../src/modules/archive/types';
import type { GuildSnapshot } from '../../../src/core/mapping/snapshot';
import { createRecordingLogger } from '../../support/fakes';
import { KeyedQueue } from '../../../src/core/util/keyedQueue';
import { progress } from './fakes';

const LINK = { id: 'link-1', discordGuildId: '100', fluxerGuildId: 'f1' };

function snapshot(): GuildSnapshot {
    return {
        guildId: '100',
        channels: [{ id: '200', type: 0, parentId: null }],
        threads: [],
    } as unknown as GuildSnapshot;
}

function parts(fields: {
    snapshot?: GuildSnapshot | null;
    channels?: ChannelProgress[];
    more?: boolean;
    failSnapshot?: boolean;
}) {
    const walked: string[] = [];
    const upkeep: string[] = [];
    const logger = createRecordingLogger();
    const p: ArchiveParts = {
        store: {
            ensureChannels: async () => {},
            channels: async () => fields.channels ?? [],
            totals: async () => {
                throw new Error('not used');
            },
        },
        snapshot: async () => {
            if (fields.failSnapshot) throw new Error('db down');
            return fields.snapshot === undefined ? snapshot() : fields.snapshot;
        },
        walks: new KeyedQueue(),
        walker: {
            walk: async (channel: ChannelProgress) => {
                walked.push(channel.channelId);
                return { messages: 1, files: 0, more: fields.more ?? false };
            },
        },
        upkeep: {
            redactOptedOut: async () => {
                upkeep.push('redact');
                return 0;
            },
            retryFiles: async () => {
                upkeep.push('retry');
            },
        },
        logger,
    };
    return { p, walked, upkeep, logger };
}

const deps = {
    excludedChannels: new Set<string>(),
    listGuildLinks: async () => [LINK],
};
const held = async () => true;

describe('archivePass', () => {
    it('checks only selected, in-scope threads even when the ordinary cursor is current', async () => {
        const guild = {
            ...snapshot(),
            threads: [
                {
                    id: '300',
                    parentId: '200',
                    archived: true,
                    locked: true,
                    name: 'test',
                    tags: [],
                    lastMessageId: '10',
                },
            ],
        };
        const { p, walked } = parts({
            snapshot: guild,
            channels: [
                progress({
                    channelId: '300',
                    kind: 'thread',
                    status: 'current',
                    afterId: '10',
                }),
            ],
        });
        const calls: string[][] = [];
        const review = {
            run: async (targets: readonly { channelId: string }[]) => {
                calls.push(targets.map((t) => t.channelId));
                return !!targets.length;
            },
        };
        const enabled = { ...deps, reviewChannels: new Set(['300', '999']) };
        await archivePass({ ...p, review }, deps, held);
        assert.deepEqual(calls, []);
        assert.equal(await archivePass({ ...p, review }, enabled, held), true);
        await archivePass(
            { ...p, review },
            { ...enabled, excludedChannels: new Set(['200']) },
            held
        );
        assert.deepEqual(calls, [['300'], []]);
        assert.deepEqual(walked, []);
    });

    it('walks due channels, then runs upkeep', async () => {
        const { p, walked, upkeep } = parts({ channels: [progress()] });
        assert.equal(await archivePass(p, deps, held), false);
        assert.deepEqual(walked, ['200']);
        assert.deepEqual(upkeep, ['redact', 'retry']);
    });

    it('walks from the cursor a live check stored after the list was read', async () => {
        const { p } = parts({});
        const reads = [progress(), progress({ afterId: '50' })];
        const cursors: string[] = [];
        await archivePass(
            {
                ...p,
                store: {
                    ...p.store,
                    channels: async () => [reads.shift() ?? assert.fail()],
                },
                walker: {
                    walk: async (channel) => {
                        cursors.push(channel.afterId);
                        return { messages: 0, files: 0, more: false };
                    },
                },
            },
            deps,
            held
        );
        assert.deepEqual(cursors, ['50']);
    });

    it('reports work left when a walk stops for time', async () => {
        const { p } = parts({ channels: [progress()], more: true });
        assert.equal(await archivePass(p, deps, held), true);
    });

    it('skips a link without a snapshot, and logs one that fails', async () => {
        const none = parts({ snapshot: null, channels: [progress()] });
        assert.equal(await archivePass(none.p, deps, held), false);
        assert.deepEqual(none.walked, []);
        const failing = parts({ failSnapshot: true });
        assert.equal(await archivePass(failing.p, deps, held), false);
        const warning = failing.logger.entries[0]?.message ?? '';
        assert.match(warning, /Archive operation failed/);
        assert.doesNotMatch(warning, /db down/);
        assert.deepEqual(failing.upkeep, ['redact', 'retry']);
    });

    it('starts no walk once the lock is lost', async () => {
        const { p, walked } = parts({ channels: [progress()] });
        assert.equal(await archivePass(p, deps, async () => false), true);
        assert.deepEqual(walked, []);
    });
});
