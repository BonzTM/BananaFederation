# BananaFederation architecture

The [relay](../src/modules/relay/index.ts) copies messages between linked Discord and Fluxer channels in both directions.
In code, a guild is a Discord server or a Fluxer community.
The bridge records which messages belong together so edits and deletions can follow the original.
[Startup](../src/main.ts) starts the relay whether or not add-ons are enabled.
[Optional modules](../src/wiring/modules.ts) share the clients and add features such as server sync and history import.

## Contents

- [Repository map](#repository-map)
- [Import rules](#import-rules)
- [Startup and shutdown](#startup-and-shutdown)
- [Message delivery](#message-delivery)
- [Linking and unlinking](#linking-and-unlinking)
- [Feature modules](#feature-modules)
- [Adding a module](#adding-a-module)
- [Configuration](#configuration)
- [Database migrations](#database-migrations)
- [Fluxer database access](#fluxer-database-access)
- [Testing](#testing)
- [What the tests cannot verify](#what-the-tests-cannot-verify)

## Repository map

| Location                       | Responsibility                                                                                                                              |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| [src/main.ts](../src/main.ts)  | Starts the process. [TypeScript](../tsconfig.json) emits CommonJS. The [container](../Dockerfile) runs `node dist/main.js`.                 |
| [src/wiring](../src/wiring/)   | Constructs services, connects event handlers and supplies dependencies to modules.                                                          |
| [src/core](../src/core/)       | Shares configuration, database setup, platform clients, health checks and the module host.                                                  |
| [src/modules](../src/modules/) | Groups behavior by feature. Only five folders supply entries in the host registry.                                                          |
| [src/tools](../src/tools/)     | Runs separate commands for queue inspection, archive verification and history repair.                                                       |
| [dashboard](../dashboard/)     | Contains the React client. [Express](../src/modules/web/app.ts) serves the API under `/api` and the production build from `dashboard/dist`. |
| [deploy](../deploy/)           | Holds PostgreSQL setup scripts, including the Fluxer grants.                                                                                |
| [test](../test/)               | Mirrors server features and adds architecture checks, database tests and rehearsals.                                                        |

### Feature map

The last column lists the other modules each folder **may import**.
It includes type dependencies. Runtime dependencies can also arrive through wiring.

| Module                                            | Job                                                                                             | Allowed module imports       |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------- |
| [links](../src/modules/links/index.ts)            | Stores guild, channel and message pairs and implements link commands.                           | None                         |
| [relay](../src/modules/relay/index.ts)            | Renders and delivers messages, retries sends and recovers missed traffic.                       | links                        |
| [threads](../src/modules/threads/index.ts)        | Mirrors threads and forum posts and recovers thread messages for guild sync.                    | relay                        |
| [guild-sync](../src/modules/guild-sync/module.ts) | Compares server structure and applies approved changes. Starts thread support and relay extras. | threads, relay               |
| [history](../src/modules/history/module.ts)       | Imports older Discord messages into Fluxer using linked destinations.                           | guild-sync, threads, relay   |
| [identity](../src/modules/identity/module.ts)     | Links accounts and synchronizes nicknames, roles and moderation.                                | history, guild-sync, relay   |
| [archive](../src/modules/archive/module.ts)       | Saves Discord data in PostgreSQL and files under the archive directory.                         | guild-sync, relay            |
| [name-sync](../src/modules/name-sync/module.ts)   | Maintains names on Fluxer copies using a separate database connection.                          | guild-sync, relay, fluxer-db |
| [fluxer-db](../src/modules/fluxer-db/index.ts)    | Encodes Fluxer keys and supplies name maintenance and offline repair operations.                | history                      |
| [web](../src/modules/web/index.ts)                | Exposes dashboard routes using the relay's services.                                            | links, relay                 |

## Import rules

[boundaries.test.ts](../test/architecture/boundaries.test.ts) checks local imports, including types.
Every local import in server code must resolve to an existing file.
The `lowerModules` table lists allowed imports. An unlisted module cannot import another module.

- Core can import only core among local files.
- A module can use core and its own files directly.
  It must use another allowed module through that folder's `index.ts`.
  This entry point is a **barrel**, a file that re-exports the public parts of a folder.
- [main.ts](../src/main.ts), wiring and tools can import implementation files directly.
  [Fluxer database restrictions](#fluxer-database-access) still apply. `main.ts` cannot import `fluxer-db`.
- Server code cannot import dashboard code.
  The dashboard can import only types from [web/types.ts](../src/modules/web/types.ts) across that boundary.
  The test also rejects direct dashboard imports of `pg`, `sequelize`, `sqlite3`, `discord.js` and `@fluxerjs/core`.

The test rejects runtime import cycles in server code.
Except for web, the barrels listed above must not load [env.ts](../src/core/config/env.ts),
the [logger](../src/core/logger/logger.ts) or the [application database](../src/core/db/sequelize.ts), even indirectly.

Keep construction in [wiring](../src/wiring/moduleRuntime.ts).
For example, history needs relay operations, but relay cannot import history.
Wiring supplies [history ports](../src/wiring/historyPorts.ts), objects that implement the operations history requests.
Tests can substitute fakes without starting clients or loading credentials.

During apply, [history planning](../src/modules/history/importer.ts) checks failed thread jobs against the Discord snapshot and active mappings.
The [store](../src/modules/history/store.ts) commits skip records and checkpoint changes together.
The [history leader](../src/modules/history/module.ts) saves each delivered completion key in `addon_settings.historyResult`.
Other notices keep their in-memory deduplication. See [history import results](operations.md#history-import-results).

## Startup and shutdown

Follow [main.ts](../src/main.ts) in this order.
[startSequence.test.ts](../test/wiring/startSequence.test.ts) checks the login barrier and shared clients.

1. [Load configuration](../src/core/config/env.ts) during import.
   Invalid input prints the collected problems and exits with status 1.
   Importing the [logger](../src/core/logger/logger.ts) exits with status 1 if the configuration directory or log paths fail the [write check](../src/core/util/storage.ts).
2. [Configure modules](../src/wiring/moduleRuntime.ts).
   An enabled archive also gets a [storage check](../src/modules/archive/index.ts) before database work.
3. [Connect and migrate the bridge database](../src/core/db/migrator.ts).
   Failure exits with status 1.
4. [Run add-on migrations](../src/core/db/moduleMigrator.ts) if add-ons are enabled.
   On failure, [startup records the failure](../src/core/modules/start.ts) and leaves the relay running.
   The Discord client requests no add-on intents or partials. A configured [sync command](../src/wiring/commands.ts) reports the failure.
5. [Build services](../src/wiring/services.ts) and install the Fluxer supervisor.
6. Start [Discord](../src/wiring/discordEvents.ts) and [Fluxer](../src/wiring/fluxerEvents.ts) together.
   The process waits for both startup calls. A [Discord login](../src/core/platforms/discordClient.ts) rejection reaches the fatal startup handler.
   The Fluxer supervisor catches initial login failure and can return with a null client.
7. [Start the enabled modules](../src/wiring/bootstrap.ts) with the Discord client and a replaceable Fluxer client reference.
8. [Start health sampling](../src/wiring/moduleRuntime.ts) and repeat every 30 seconds.
   [Probes](../src/core/health/MetricsService.ts) on `BF_METRICS_PORT` expose `/livez` for liveness and `/readyz` for [readiness](operations.md#readiness-and-degraded-operation).
9. Launch [channel catch-up](../src/modules/relay/catchUp/runtime.ts) in the background so recovered messages can use the same rendering as live traffic.
10. Start the [dashboard server](../src/modules/web/app.ts) if `BF_ENABLE_WEB_DASHBOARD` is enabled.

The [logger](../src/core/logger/logger.ts) writes to the console and to `logs/combined.log` and `logs/error.log` under the configuration directory.
The log level is `info` in production and `debug` elsewhere. The error file receives errors only.

### Fluxer recovery

On ready and [every 30 seconds](../src/wiring/moduleRuntime.ts), the [health service](../src/core/health/HealthCheckService.ts) checks the Fluxer application API, client readiness and shard connections.
Without `BF_FLUXER_HEALTH_URL`, only an unready client or a disconnected shard counts toward restart.
Gateway sampling continues every 30 seconds while one REST probe runs in the background. A REST failure alone leaves the gateway running. The service warns at most once every ten minutes, logs periodic status at debug and logs transitions at info.
With the URL configured, either a REST failure or a gateway failure counts. The service pushes that combined status to the monitor.
Health checks detach from destroyed clients and failed logins and follow the replacement client.
An API block suppresses the down callback. Without a push URL, a connected gateway stays healthy for restart decisions. Gateway failures still accumulate during the block. The next failed check after expiry can trigger a restart.

The [supervisor](../src/core/platforms/fluxerSupervisor.ts) acts on a down count of at least five while idle.
It resets the count, destroys the old client, clears the reference and waits three seconds before login. Successful login resets the count again so failures during login do not count against the new session.
If destruction fails, it keeps the old reference and retries destruction after the wait described below.

- Initial login, destruction or restart failure starts a fixed 20-minute wait.
- After three restart attempts without recovery, the next qualifying down count starts the same wait.
- Health recovery cancels the timer, resets attempts and requests a queue drain toward Fluxer.
- A retry checks the current client again before destroying it. Shutdown blocks retries, including login during the three-second gap.

[fluxerSupervisor.test.ts](../test/core/platforms/fluxerSupervisor.test.ts) covers these cases and the separate drain toward Discord.

### Stopping

When startup returns a module handle, [shutdown.ts](../src/core/modules/shutdown.ts) registers SIGTERM and SIGINT listeners.
The [host](../src/core/modules/host.ts) stops successfully started modules in reverse order.
They share **eight seconds**. After the deadline it still requests remaining stops without waiting.
The listener sends the original signal to the process again.
A one-second fallback exits with 128 plus the signal number if the process stays alive.
This deadline covers add-ons only.

## Message delivery

A gateway is a platform connection that delivers events.
A webhook is a channel endpoint the bridge uses to post a copy.
Trace an ordinary channel message through two queues with different jobs.

1. **Select the event.** [Discord](../src/wiring/discordEvents.ts) and [Fluxer](../src/wiring/fluxerEvents.ts)
   register `MessageCreate` listeners. They skip the client's own messages and keep command strings out of live relay.
   [Channel checks](../src/modules/relay/channels.ts) leave threads to the thread relay.
   With `BF_RELAY_TYPING=true`, each client registers `typingStart` immediately after `messageCreate` and starts the [typing relay](../src/modules/relay/typing.ts) without waiting for catch-up or delivery.
   Each new Fluxer client gets a fresh listener and throttle for sends to Discord, while the Discord listener keeps its throttle and resolves channels through the current Fluxer client.
2. **Order the work.** The [catch-up gate](../src/modules/relay/catchUp/gate.ts) queues work in memory by source platform and channel.
   Live traffic waits behind a recovery pass that holds that channel.
   During recovery the gate checks for existing copies or queued work before relaying.
3. **Resolve the pair.** [Discord to Fluxer](../src/modules/relay/messageRelay/DiscordToFluxerMessageRelay.ts)
   and [Fluxer to Discord](../src/modules/relay/messageRelay/FluxerToDiscordMessageRelay.ts) look up the channel and guild links.
   They skip messages from the linked source webhook to prevent echoes.
4. **Render the copy.** The [Discord transformer](../src/modules/relay/messageTransformer/DiscordMessageTransformer.ts)
   or [Fluxer transformer](../src/modules/relay/messageTransformer/FluxerMessageTransformer.ts) builds the webhook payload.
   [Rendering hooks](../src/modules/relay/fidelity/hooks.ts) use the service for mapped mentions, emojis, replies and stickers.
   The [rendering service](../src/modules/relay/module.ts) runs only while guild sync runs. Plain formatting remains available without it.
5. **Reserve delivery.** The [database queue](../src/modules/relay/MessageQueueService.ts) serializes attempts by direction and source message ID.
   It checks for existing work, rechecks the link and saves the payload with an uncertain outcome before posting.
   With `BF_DISABLE_MESSAGE_QUEUE` set to true, [services](../src/wiring/services.ts) omit this queue and the directional relays send directly.
6. **Post the webhook.** [WebhookService](../src/modules/relay/WebhookService.ts) sends to the destination.
   Fluxer can reject a native reply or sticker. The service can retry with a quote or images.
7. **Record the copy.** The queue saves the returned destination ID as a receipt.
   [LinkService](../src/modules/links/LinkService.ts) records both message IDs against the channel link.
   A saved receipt lets a later attempt finish linking without another post.

### Edits and deletes

Both event files use `orderedChange` for updates and deletes.
[Edit detection](../src/modules/relay/edits.ts) distinguishes content changes from pin and preview updates.
[applyEdit](../src/modules/relay/messageRelay/applyEdit.ts) and the delete handlers ask the queue about outstanding work first.
An edit can replace a pending payload without resetting its age. A delete removes an unsent entry.
A pending receipt gets linked first.

For a linked copy, an edit renders again and edits the destination webhook message.
For bulk deletes, Discord's `MessageBulkDelete` and Fluxer's `MessageDeleteBulk` enter the same channel gate.
The relay checks up to [100 message IDs](https://docs.discord.com/developers/resources/message#bulk-delete-messages) in one query after earlier copies finish. It warns once per oversized batch with the number of excess IDs it ignored.
It runs the single-delete handler serially for each linked or queued ID. One failed delete leaves later IDs eligible.
The delete handlers fetch the destination message, delete it and then remove its message link.

### Delivery failures

[Attempt policy](../src/modules/relay/relayAttempt.ts) treats HTTP 429 and Fluxer API blocks as throttling.
The retry delay uses at least 30 seconds and caps a server delay at one day.
Other 4xx responses except 408 count as rejections and can end delivery.
A timeout or server error can leave the result unknown.
**A retry can duplicate a post** if the destination accepted it before the bridge recorded a receipt.

[Discord readiness](../src/wiring/discordEvents.ts) triggers a drain and starts a 30-second drain interval.
The [queue](../src/modules/relay/MessageQueueService.ts) stops retrying at a count of 20.
A drain expires active entries without receipts after `BF_QUEUE_TTL_MS` (default 300000 milliseconds, or five minutes).
It clears their payloads. Rows with delivery receipts escape this expiry.
See [queue inspection](operations.md#queue-inspection) before attempting recovery.

## Linking and unlinking

[LinkService](../src/modules/links/LinkService.ts) separates three questions.

| Record       | Question                                                                                  |
| ------------ | ----------------------------------------------------------------------------------------- |
| Guild link   | Which Discord server and Fluxer community belong together?                                |
| Channel link | Which two channels and webhook credentials carry traffic for that guild link?             |
| Message link | Which Discord and Fluxer message IDs identify one conversation item on that channel pair? |

[Discord](../src/wiring/discordEvents.ts) and [Fluxer](../src/wiring/fluxerEvents.ts) register `help`, `stats`, `link`, `unlink`, `list` and `autolink`.
The [default prefix](../src/core/commands/commandPrefix.ts) is `!b ` including the space. [Configuration](../src/core/config/config.ts) accepts `BF_COMMAND_PREFIX` to override it.

Both clients ignore bridge commands from bots and in DMs. The identity module listens separately for unprefixed account-linking DMs.
Chat checks your permissions only in the server where you type the command.
On both platforms, [link and unlink](../src/modules/links/commands/) require Manage Guild for servers and Manage Webhooks for channels.

**Warning.** Confirming a channel pair enables real traffic. Unlinking a guild removes all its channel pairs.
Use the [private channel procedure](installation.md#start-and-link) for a manual check.

For servers, `!b link <remote-guild-id>` issues an eight-character code. Someone with Manage Guild in the named server on the other platform must run `!b link accept <code>` there within 10 minutes.
[Wiring](../src/wiring/services.ts) shares one in-memory [request store](../src/modules/links/commands/guildRequests.ts) across both platforms. A restart clears it.
The store checks the destination and consumes the code before `createGuildLink` checks both servers for existing bridges. A failed write requires a fresh request.

Only the accepting server receives the success reply. The requesting server gets no automatic notice. Run `!b list` there to check the new bridge. Before the first channel pair, it reports “No channel links found for this server.”

For channels, `!b link <remote-channel-id>` previews a pair and `!b link confirm` accepts it.
[Unlink](../src/modules/links/commands/discord/UnlinkDiscordCommandHandler.ts) uses the same two steps with `unlink`.
The [Discord](../src/modules/links/commands/discord/LinkDiscordCommandHandler.ts)
and [Fluxer](../src/modules/links/commands/fluxer/LinkFluxerCommandHandler.ts) handlers keep separate pending actions.
[PendingActions](../src/modules/links/commands/pendingActions.ts) keys each preview by invoking guild and author.
A new preview in that handler replaces the previous one. Confirmation consumes it. The timer expires it after five minutes.

The dashboard's [guild](../src/modules/web/routes/guilds.ts) and [channel](../src/modules/web/routes/channels.ts) routes
use the same link operations as chat. The preview timer belongs to chat.
[Dashboard link creation](operations.md#dashboard-link-operations) requires login on both platforms and Manage Guild on both servers to pair them.
For [existing pairs](../src/modules/web/routes/linkRoutes.ts), permission on either server suffices. Guild removal requires Manage Guild. Channel operations require Manage Webhooks.

- [linkChannel](../src/modules/links/linkChannel.ts) checks availability, creates the Discord webhook, creates the Fluxer webhook and saves the pair.
  If a later step fails, it tries to delete each new webhook. This cleanup compensates for work outside PostgreSQL.
- [Unlink operations](../src/modules/links/unlinkWebhooks.ts) pass the invoking side, guild and expected row ID to the service.
  The service removes a row only if its ID matches the previewed ID.
  Guild removal lists channels inside the transaction.
  Cleanup deletes the webhooks only after the database removal succeeds.
  A failed cleanup leaves a log entry for [operator review](operations.md#dashboard-link-operations).

The [link caches](../src/modules/links/db/cachedrepos/) invalidate transactional removals after commit.
Channel removal also invalidates message links deleted by the database cascade.
Message counts have a separate generation so creating a message link preserves unrelated lookup results. A read that spans invalidation returns its snapshot to the caller but cannot cache it.

## Feature modules

[modules.ts](../src/wiring/modules.ts) registers `guildSync`, `history`, `identity`, `archive` and `nameSync` in that order.
Each entry has a key, an enable check and an optional factory that constructs the module.
[host.ts](../src/core/modules/host.ts) limits registrations to 16 and rejects duplicate module names.
[start.ts](../src/core/modules/start.ts) reports missing factories and failed starts as degraded.
Construction happens before protected startup. A factory that throws can still fail process startup.

### Modes and failures

**Warning.** Dry-run and read-only do not isolate a test instance.
The base relay can send in either mode. [Archive](../src/modules/archive/module.ts) can still write local data.
[Thread traffic, pins and reactions](operations.md#write-boundaries) can run in dry-run.

[resolveMode](../src/modules/guild-sync/cycle.ts) decides what a structure sync cycle may do.

- **Read-only** skips the cycle. The kill switch, process read-only or link read-only wins.
- **Dry-run** allows planning without applying structural changes.
- **Apply** requires `BF_ADDONS_ALLOW_APPLY=true` and an apply decision for that guild link.
  The [schema](../src/core/config/config.ts) rejects `BF_ADDONS_MODE=apply` at startup.

A failed start switches all add-ons to read-only. The [host](../src/core/modules/host.ts) still starts the remaining modules in sequence.
[IsolationBoundary](../src/core/modules/isolation.ts) logs exceptions from tasks wrapped with `run`, including stop timeouts,
and switches the shared [mode controller](../src/core/modules/mode.ts) to read-only.
A live `handler` counts ordinary failures per module and task.
Five failures within a minute pause that handler for five minutes. It drops events during the pause.

## Adding a module

Use [name-sync](../src/modules/name-sync/module.ts) as an example of a hosted feature.
Steps that mention a specific dependency apply only if the feature needs it.

1. Pin the expected behavior in [module tests](../test/modules/).
2. Add the switch and typed configuration through the [settings procedure](#configuration).
3. Update `lowerModules` in [boundaries.test.ts](../test/architecture/boundaries.test.ts) only if the new module imports another module or another module imports it.
4. Include the new barrel in that test's import restrictions.
5. Implement [FeatureModule](../src/core/modules/host.ts) in `src/modules/<feature>/module.ts` with a unique name, `start` and `stop`.
6. Wrap live listeners with the supplied [boundary](../src/core/modules/isolation.ts).
7. Release listeners, timers and owned resources in `stop`.
8. Export the factory and public types from the folder's `index.ts`.
9. Declare any new dependencies in [ModuleDeps or BridgePorts](../src/wiring/modules.ts).
10. Supply new shared inputs in [bootstrap.ts](../src/wiring/bootstrap.ts) or concrete service adapters in [moduleRuntime.ts](../src/wiring/moduleRuntime.ts).
11. Add the registration to [moduleRegistrations](../src/wiring/modules.ts) in the required start order.
12. Update the ordered keys and switch cases in [modules.test.ts](../test/wiring/modules.test.ts).

**Warning.** A privileged Discord subscription can prevent login if the bot lacks permission.
Check the [bot setup](installation.md#configure-the-bots) before requesting one.

13. Add conditional [intents and partials](../src/core/modules/intents.ts) if needed.
    Intents select gateway events. Partials let handlers receive incomplete objects for uncached data.
14. Register optional Discord commands in [commands.ts](../src/wiring/commands.ts) with a migration-failure response.
    Register base relay commands in [discordEvents.ts](../src/wiring/discordEvents.ts) and [fluxerEvents.ts](../src/wiring/fluxerEvents.ts).
15. Add a [module migration](#database-migrations) for persistent schema changes.
16. Document write permissions and recovery in [operations](operations.md#write-boundaries).
17. Cover disabled, failed and stopping states in [wiring](../test/wiring/) and [host tests](../test/core/modules/host.test.ts).
18. Test the module flags in [modules.test.ts](../test/core/config/modules.test.ts).
19. If storage needs a startup check, follow the archive example in [main.ts](../src/main.ts) before database initialization.
20. Run the [checks](#testing) for the affected paths.

## Configuration

[env.ts](../src/core/config/env.ts) loads dotenv and parses the bridge environment once at import.
[config.ts](../src/core/config/config.ts) defines the Zod schema and converts inputs to runtime settings.
Restart the process to reload them. Standalone [tools](../src/tools/) have separate input readers.

For bot tokens, health tokens and database passwords, `parseConfig` checks the explicit `secrets` list.
A nonempty `*_FILE` setting supplies a path. The loader trims the file contents and prefers them over a direct value.
An unreadable file fails startup. The suffix does not work automatically for every field.

### Adding a setting

1. Define its input, validation and default in [config.ts](../src/core/config/config.ts).
2. Map it to the runtime output there.
3. Extend [ModulesConfig](../src/core/config/modules.ts) for a module field or [env.ts](../src/core/config/env.ts) for a new top-level export.
4. Add supported file-backed secrets to `secrets`.
5. Record the reader, defaults, invalid cases and file support in [settings.ts](../test/core/config/settings.ts).
6. Update the full input fixture in [config.test.ts](../test/core/config/config.test.ts).
7. Document the setting in [.env.example](../.env.example) and [installation](installation.md#settings).
8. Run [settings.test.ts](../test/core/config/settings.test.ts) and the parser tests.

## Database migrations

The [bridge configuration](../src/core/config/config.ts) accepts PostgreSQL only.
Sequelize manages the connection. Umzug runs migrations and records their names in two ledgers.

| Ledger             | Contents and discovery                                                                                                                                                                                                        |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SequelizeMeta`    | [Base migrator](../src/core/db/migrator.ts) loads `.ts` files from source or `.js` files from the build, ignoring declarations, for links, the delivery queue and recovery. It records filenames such as `00001-baseline.js`. |
| `addon_migrations` | [Module migrator](../src/core/db/moduleMigrator.ts) runs an explicit ordered list for settings, mappings, threads, identity, archive and history. It records names without extensions, such as `00001-addon-baseline`.        |

The [module ledger](../src/core/db/schema.ts) uses a separate Sequelize model to avoid reusing the base ledger.
All enabled add-on installations run the same migration list, regardless of individual switches.

**Never edit an applied migration.** The runners track names. Changing the body will not replay it on an existing database.
This is a review rule. The runners do not check file hashes.

### Adding a migration

1. Choose the ledger that owns the data.
2. Add the next numbered TypeScript file beside [base 00005](../src/core/db/migrations/00005-webhook-token-pending.ts)
   or [module 00021](../src/core/db/moduleMigrations/00021-ownership.ts).
3. Implement `up` and `down` using the neighboring migration's query interface.
4. For a module migration, import the file in [moduleMigrator.ts](../src/core/db/moduleMigrator.ts).
5. Append its name, `up` and `down` to `MIGRATIONS` there.
   The base migrator discovers files matching its own extension automatically.
6. Update affected [models](../src/core/db/models/index.ts) or [module table definitions](../src/core/db/schema.ts).
7. Update the module list in [addon-tables.test.ts](../test/integration/addon-tables.test.ts) for a new module migration.
8. Verify the [Compose rehearsal](../test/rehearsal/compose.mjs) applies all registered module migrations on first startup and none on restart.
9. For a base migration, update the expected names in [migrator tests](../test/core/db/migrator.test.ts) and add explicit imports and calls where needed in [links](../test/integration/links.test.ts), [history resolution](../test/integration/history-resolution.test.ts) and [catch-up store cases](../test/modules/relay/catch-up-store-cases.ts).
10. For a new base migration, update the expected count in the [archive rehearsal](../test/rehearsal/archive.ts), which discovers compiled files.
11. Test a fresh database and a populated upgrade in [integration](../test/integration/).
12. Check a second startup for pending work using the [image rehearsal](../test/rehearsal/image.sh).

## Fluxer database access

Ordinary relay uses platform clients and webhooks.
The running bridge keeps Fluxer's storage details in [fluxer-db](../src/modules/fluxer-db/index.ts).
For example, [keys.ts](../src/modules/fluxer-db/keys.ts) constructs row keys using encoded IDs and ten-day message buckets.
Keeping these assumptions together limits what needs review when Fluxer changes its layout.

**Warning.** Never give the running bridge the Fluxer owner's credentials.
[Setup SQL](../deploy/fluxer-bridge.sql) expects a separately provisioned login, default `bananafederation_bridge`.
The owner registers each guild and bot. The login gets schema usage and execution of five functions by default. Installer 3 independently enables `give_messages_to_member` and `give_threads_to_member` together with `-v message_ownership=on` and `rotate_webhook_token` with `-v webhook_rotation=on`.

| Function in `bananafederation` | Purpose                                                                                        |
| ------------------------------ | ---------------------------------------------------------------------------------------------- |
| `storage_contract`             | Read installer version, physical layout and declared ownership and rotation fields.                         |
| `rotate_webhook_token` | Probe or replace an incoming bot webhook token in place for a registered guild. |
| `guild_allowed`                | Check the guild and bot registration.                                                          |
| `set_webhook_names`            | Change display names on eligible webhook messages.                                             |
| `give_webhook_threads`         | Transfer eligible webhook-owned threads to the bot.                                            |
| `give_messages_to_member`      | Preview or assign registered bot webhook copies to a human member and ensure the author index. |
| `give_threads_to_member` | Preview or transfer bot-owned forum and media posts to the member who already owns the bridge starter. |
| `lower_created_buckets`        | Move a channel's search start back to include older messages.                                  |

[boundaries.test.ts](../test/architecture/boundaries.test.ts) permits imports of fluxer-db only from itself, name-sync, wiring and tools.
Name-sync must use the barrel. Only fluxer-db itself and tools may import its `rewrite/` files directly.
The barrel re-exports repair operations, so the path check does not restrict individual exported symbols.
The test also bans direct server imports of `pg` and checks the four files that construct Sequelize instances.

[Offline rotation](operations.md#rotate-a-fluxer-webhook-token) requires installer 3 and the bridge login.
The definer function uses the webhook ID and JSON-quoted token key from Fluxer `fluxer-release@2026.1130.3209`.
It changes both keys and the token in one update. It preserves the ID, version and secondary rows.
Base migration 00005 creates `fluxer_webhook_rotations` keyed by webhook ID, with a pending token and creation timestamp.
[Rotation storage](../src/tools/rotationStore.ts) groups channel links and optional history jobs by webhook ID.
It refuses inconsistent credentials. It updates every reference and removes the pending row in one transaction.
The tool acquires the Fluxer advisory lock before committing the recovery value and holds it through the Fluxer transaction.
Recovery takes the same lock on a fresh connection before probing and clearing.
Only a confirmed result permits promotion or cleanup. Resolve pending tokens before downgrade.
Name sync and ownership retain version 2 compatibility.

**Warning.** The offline history tool connects as the owner of `fluxer_kv`. Stop the bridge and Fluxer before `--apply`.

[Thread moves](../src/modules/fluxer-db/rewrite/threadJob.ts) use the same planner for preview and apply.
The planner moves channel override keys with the thread ID. Each Fluxer transaction stays open through the bridge update.
The databases commit separately. A lost commit acknowledgement triggers one fresh read of the affected database. Only a confirmed Fluxer rollback permits bridge reversal. [Check both databases](operations.md#thread_move_uncertain) if the outcome remains uncertain or reversal fails.

The [offline history tool](../src/tools/historyRewrite.ts) opens connections and delegates storage queries to [fluxer-db](../src/modules/fluxer-db/rewrite/side.ts).
The boundary test rejects both Fluxer storage markers elsewhere in server source.
The [contract](../src/modules/fluxer-db/contract.ts) records the physical layout, logical keys and fields from Fluxer 583f230.
Offline preflight also rejects a shadow relation. Both paths use the same [comparison](../src/modules/fluxer-db/layout.ts).
At startup and before each pass, name sync checks the installed version and physical layout before calling any write function.
Failure pauses only name maintenance. The scheduler retries without restarting the bridge.
The offline tool’s privileged access is separate from [online maintenance](operations.md#enhanced-fluxer-access).
A changed key format can miss rows. Changed fields or bucket semantics can invalidate name updates, thread ownership or search repair.
The [layout check](../src/modules/fluxer-db/rewrite/preflight.ts) cannot prove that Fluxer still interprets the data the same way.

## Testing

Use only synthetic IDs in test fixtures. Never paste IDs, names or content from a real community.

Use [Node 24](../.nvmrc) and [pnpm 10.27.0](../package.json) from the repository root.
Install with `corepack pnpm install --frozen-lockfile`.
For [local development](../README.md#local-development), run `pnpm start` or [`task dev:bot`](../Taskfile.dev.yml).
Both use the same `.js` ledger names.
Run `pnpm --dir dashboard dev` in another terminal for the [development UI](../dashboard/package.json).
In production, [Express](../src/modules/web/app.ts) serves `dashboard/dist` with `BF_ENABLE_WEB_DASHBOARD=true`, a required `BF_SESSION_SECRET` and [BF_WEB_PORT](../src/core/config/config.ts) (default 9092).

Before splitting or changing code, capture the current behavior in a focused test.
For a bug, add a failing case for the expected result first. Test order is a review convention.
Run one file with `node --import tsx --test <file>`.
Select a case with `node --import tsx --test --test-name-pattern='pattern' <file>`.

| Check                                                                                          | Command                                                         |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| [Core](../test/core/), [modules](../test/modules/), [wiring](../test/wiring/) and architecture | `corepack pnpm test`                                            |
| [Import boundaries](../test/architecture/boundaries.test.ts) alone                             | `node --import tsx --test test/architecture/boundaries.test.ts` |
| [Test types](../tsconfig.test.json)                                                            | `corepack pnpm run typecheck:test`                              |
| [Server build](../package.json)                                                                | `corepack pnpm run build`                                       |
| [Full package verification](../package.json), excluding integration and image checks           | `corepack pnpm run verify`                                      |

[Task](../Taskfile.yml) provides [development](../Taskfile.dev.yml) and [production](../Taskfile.prod.yml) shortcuts.
`task dev:install` installs dependencies. `task prod:build` builds the server and dashboard.
The Taskfiles define no test targets.

**Warning.** Integration tests drop databases. Use a disposable PostgreSQL 16 instance. The installer tests require the PostgreSQL client (`psql`) on PATH.

1. Set `BF_TEST_POSTGRES_URL` to the disposable instance.
2. Run `corepack pnpm run test:integration`.
3. Check that zero tests skipped. [Link tests](../test/integration/links.test.ts), for example, skip without the URL.

For the [image rehearsal](../test/rehearsal/image.sh), follow the [isolated build](../README.md#build-an-isolated-candidate).
It supplies the local image ID and pinned PostgreSQL image.
Run `bash test/rehearsal/image.sh "$image"` with that ID.
The [script](../.github/scripts/check-image-credentials.sh) checks that the image contains no credentials.
The rehearsal runs [Compose](../test/rehearsal/compose.sh) on internal networks.

### Function size

Keep hand-written server functions at or below 60 physical lines, including the declaration and closing line.
This is a review rule. Neither [ESLint](../eslint.config.mts) nor the architecture test enforces it.
The only longer functions under `src/` are [baseline up](../src/core/db/migrations/00001-baseline.ts)
and [createIdentityTables](../src/core/db/moduleMigrations/00005-history-identity.ts).
Leave those migrations intact. This count excludes tests and dashboard code.

## What the tests cannot verify

The suite uses [platform fakes](../test/support/platformFakes.ts) and [real PostgreSQL](../.github/workflows/code-quality.yml).
The image rehearsal uses no live bot credentials.
Not verified: no run against live Discord or Fluxer is recorded.
Gateway behavior, real permissions and webhook delivery still need a [private channel check](installation.md#start-and-link).

## Message ownership

[Name-sync](../src/modules/name-sync/module.ts) hosts this optional step after name, thread and search maintenance.
Wiring supplies the confirmation notice and combines the identity link callbacks.
The first scheduled pass seeds existing links. Each pass repairs missing jobs and detects relinks.
Only a Discord-led, registered guild can run a preview or apply. The writer rechecks mode before each batch.
With the switch off, name-sync retains its installer v1 check. Ownership separately checks for installer v2 and permission to execute the transfer function. The thread step requires both grants and the extended channel layout. A message-only installation keeps transferring messages and warns once per unchanged problem.

Apply runs `giveThreads` before ownership. After recording messages, the worker checks up to 500 newly owned starters and up to 500 older active synced threads per member. [Migration 00022](../src/core/db/moduleMigrations/00022-thread-ownership.ts) adds nullable `threadOutcome` and `threadRetryAt` to the copy ledger. Apply checks posts only after successful bot ownership maintenance. The database enforces at least ten minutes between attempts. Omitted results advance through `retry1`, `retry2`, then `refused`. Successful results end at `given` or `already`. Preview records no thread outcome.

Fluxer release `2026.1130.3209` defines the keys in `fluxer_api/src/api/Tables.ts` (`Users`, `GuildMembers`, `Channels`, `Messages`, `Webhooks`). `database/PostgresKvQueryExecutor.ts` uses `encodeValue` and `rowKey` for tagged bigints and separator 31. The active channel key ends in `false`. `fluxer_messages/src/shard_impl.rs` defines `snowflake_to_bucket` and `message_row_key`. `MessageSendService.sendWebhookMessage` uses the thread ID for a forum starter. Only the active thread channel’s `owner_id` and update timestamp change. No membership or thread state changes.

[Migration 00021](../src/core/db/moduleMigrations/00021-ownership.ts) creates per-link jobs and a persistent message ledger.
The [store](../src/modules/name-sync/ownershipStore.ts) combines history, channel relay, thread relay and mapped starters.
The last three need a Discord archive author and a raw message without a webhook ID.
A starter uses the thread ID as its message ID on each platform.
The job joins the current account pair and exact link timestamp. The worker checks the pair immediately before dispatch and again in a short transaction when recording the result.
No bridge transaction spans Fluxer calls. An unlink during dispatch leaves the ledger intact and stops further batches.
It checks opt-outs before dispatch and waits ten minutes for attachments and edits.
Each pass checks up to ten members per guild and 500 copies per member.
Previews advance a separate cursor. Apply skips recorded outcomes, including refusals.
Completed jobs stay in rotation for later copies. Failures back off from one to 64 minutes.

The two databases commit independently. If Fluxer commits first and the bridge loses the reply,
the same target receives `already` on retry. The function retains webhook fields for later relay edits.
Review [operational limits and reversal](operations.md#message-ownership) before enabling it.
