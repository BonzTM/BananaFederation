import { RelayHealth } from './RelayHealth';
import http from 'http';
import { Counter, Gauge, Registry, collectDefaultMetrics } from 'prom-client';
import logger from '../logger/logger';

export default class MetricsService {
    private readonly registry = new Registry();

    public readonly health = new RelayHealth();
    private readonly ready = this.gauge(
        'bananafederation_relay_ready',
        '1 when base relay dependencies are ready'
    );
    private readonly database = this.gauge(
        'bananafederation_database_ready',
        '1 when the base database probe is fresh and available'
    );
    private readonly databaseAt = this.gauge(
        'bananafederation_database_success_timestamp_seconds',
        'Last successful base database sample'
    );
    private readonly addons = this.gauge(
        'bananafederation_addons_enabled',
        '1 when add-ons are configured'
    );
    private readonly migrations = this.gauge(
        'bananafederation_addons_database_ready',
        '1 if add-on startup migrations succeeded'
    );
    private readonly degraded = this.gauge(
        'bananafederation_addons_degraded',
        '1 on add-on startup, isolation, sampling, history or archive problems'
    );
    private readonly countsAt = this.gauge(
        'bananafederation_addons_sample_timestamp_seconds',
        'Last successful add-on recovery sample'
    );
    private readonly history = this.gauge(
        'bananafederation_history_unfinished',
        'Unfinished history reservations including in-flight sends, -1 unknown'
    );
    private readonly failed = this.gauge(
        'bananafederation_history_failed',
        'Failed history jobs, -1 unknown'
    );
    private readonly archive = this.gauge(
        'bananafederation_archive_blocked',
        'Failed or forbidden archive channels, -1 unknown'
    );
    private readonly files = this.gauge(
        'bananafederation_archive_file_problems',
        'Failed or unavailable archive files, -1 unknown'
    );
    public readonly queueEnabled = this.gauge(
        'bananafederation_queue_enabled',
        '1 if the retry queue is enabled'
    );
    public readonly queueAt = this.gauge(
        'bananafederation_queue_sample_timestamp_seconds',
        'Last successful queue sample'
    );
    public readonly recoveryEnabled = this.gauge(
        'bananafederation_channel_recovery_enabled',
        '1 if channel catch-up is enabled'
    );
    public readonly recoveryAt = this.gauge(
        'bananafederation_channel_recovery_sample_timestamp_seconds',
        'Last channel catch-up result'
    );

    public readonly queueAge = this.gauge(
        'bananafederation_queue_oldest_seconds',
        'Age of oldest unresolved queue entry, -1 before sampling'
    );
    public readonly queueReview = this.gauge(
        'bananafederation_queue_review',
        'Rejected, expired or exhausted queue entries, -1 before sampling'
    );
    public readonly recoveryFailures = this.gauge(
        'bananafederation_channel_recovery_failures',
        'Failed reads and deliveries in the last channel scan'
    );
    public readonly recoveryPending = this.gauge(
        'bananafederation_channel_recovery_pending',
        'Incomplete channel directions in the last scan, -1 when unavailable'
    );
    public readonly recoverySuccess = this.gauge(
        'bananafederation_channel_recovery_success_timestamp_seconds',
        'Time of last complete channel scan'
    );
    public readonly discordUp: Gauge;
    public readonly fluxerUp: Gauge;
    public readonly healthPingMs: Gauge<'bot'>;
    public readonly messagesRelayed: Counter<'direction'>;
    public readonly messageRelayErrors: Counter<'direction'>;

    constructor(port: number) {
        collectDefaultMetrics({ register: this.registry });

        this.queueAge.set(-1);
        this.queueReview.set(-1);
        this.recoveryPending.set(-1);
        this.recoveryFailures.set(-1);
        this.discordUp = new Gauge({
            name: 'bananafederation_discord_up',
            help: '1 if Discord bot is healthy, 0 otherwise',
            registers: [this.registry],
        });

        this.fluxerUp = new Gauge({
            name: 'bananafederation_fluxer_up',
            help: '1 if Fluxer bot is healthy, 0 otherwise',
            registers: [this.registry],
        });

        this.healthPingMs = new Gauge({
            name: 'bananafederation_health_ping_ms',
            help: 'Health check round-trip ping in milliseconds',
            labelNames: ['bot'],
            registers: [this.registry],
        });

        this.messagesRelayed = new Counter({
            name: 'bananafederation_messages_relayed_total',
            help: 'Total number of messages successfully relayed',
            labelNames: ['direction'],
            registers: [this.registry],
        });

        this.messageRelayErrors = new Counter({
            name: 'bananafederation_message_relay_errors_total',
            help: 'Total number of message relay errors',
            labelNames: ['direction'],
            registers: [this.registry],
        });

        this.listen(port);
    }

    private readonly typingCounters = new Map<string, Counter<'direction'>>();

    countTyping(direction: string, outcome: 'sent' | 'throttled') {
        let counter = this.typingCounters.get(outcome);
        if (!counter) {
            counter = new Counter({
                name: `bananafederation_typing_${outcome}_total`,
                help: `Total typing indicators ${outcome}`,
                labelNames: ['direction'],
                registers: [this.registry],
            });
            this.typingCounters.set(outcome, counter);
        }
        counter.inc({ direction });
    }

    private afkMoves?: Counter<'outcome'>;

    countAfkMove(outcome: string) {
        this.afkMoves ??= new Counter({
            name: 'bananafederation_afk_moves_total',
            help: 'Total AFK moves by outcome',
            labelNames: ['outcome'],
            registers: [this.registry],
        });
        this.afkMoves.inc({ outcome });
    }

    private gauge(name: string, help: string) {
        return new Gauge({ name, help, registers: [this.registry] });
    }

    private updateHealth() {
        const state = this.health.snapshot();
        this.discordUp.set(Number(state.discord));
        this.fluxerUp.set(Number(state.fluxer));
        this.ready.set(Number(state.ready));
        this.database.set(Number(state.database));
        this.databaseAt.set(state.dbAt / 1000);
        this.addons.set(Number(state.enabled));
        this.migrations.set(Number(state.migrated));
        this.degraded.set(Number(state.degraded));
        this.countsAt.set(state.addonAt / 1000);
        this.history.set(state.counts?.historyHolds ?? -1);
        this.failed.set(state.counts?.historyFailed ?? -1);
        this.archive.set(state.counts?.archiveBlocked ?? -1);
        this.files.set(state.counts?.archiveFileProblems ?? -1);
    }

    private listen(port: number) {
        const server = http.createServer(async (req, res) => {
            try {
                if (req.method !== 'GET' && req.method !== 'HEAD') {
                    res.writeHead(405, { Allow: 'GET, HEAD' }).end();
                    return;
                }
                res.setHeader('Cache-Control', 'no-store');
                if (req.url === '/livez' || req.url === '/readyz') {
                    const ok =
                        req.url === '/livez' || this.health.snapshot().ready;
                    res.writeHead(ok ? 204 : 503).end();
                } else if (req.url === '/metrics') {
                    this.updateHealth();
                    const metrics = await this.registry.metrics();
                    res.setHeader('Content-Type', this.registry.contentType);
                    res.end(metrics);
                } else res.writeHead(404).end();
            } catch {
                logger.error('Cannot collect health or metrics');
                res.writeHead(503).end();
            }
        });

        server.listen(port, () => {
            logger.info(`Metrics server listening on port ${port}`);
        });
    }
}
