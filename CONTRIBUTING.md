# Contributing

Contributors should read the [architecture](docs/architecture.md) before changing a module.

## Development

The TypeScript bridge lives in [src/](src/). The [dashboard/](dashboard/) directory contains the React app.
The bridge serves its API from [src/modules/web/](src/modules/web/). Find tests in [test/](test/) and deployment SQL in [deploy/](deploy/).

### Verification

Use [Node.js 24.18.0](.nvmrc) and [pnpm 10.27.0](package.json).
From the repository root, install dependencies and run the checks.

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm run verify
```

`verify` checks formatting, lint and types, runs unit tests, audits dependencies,
builds the bridge and dashboard, and checks product names.
Use `pnpm test` for unit, wiring and architecture tests or `pnpm run build` to compile the bridge.

### Run the bridge without the platforms

```sh
corepack pnpm run verify:runtime
```

This needs Docker. It starts the compiled bridge with a disposable PostgreSQL between local stand-ins for Discord and Fluxer.
It links two servers with the chat commands, relays messages, edits and deletions both ways, restarts the bridge and checks that a missed message arrives once.
It uses no real token. The [stand-ins](test/runtime/platforms.mjs) do not check bot permissions, rate limits or content rules.
Set `EVIDENCE_DIR` to choose the folder for the log and the messages.

### Build an isolated candidate

With Docker Compose, Git, OpenSSL and jq installed, run these commands from a clean checkout.
The [image check](test/rehearsal/image.sh) uses disposable PostgreSQL on internal networks without live bot credentials.

```sh
image=$(docker build --quiet --build-arg GIT_COMMIT="$(git rev-parse HEAD)" \
  --build-arg BUILD_DATE="$(git show -s --format=%cI HEAD)" \
  --build-arg APP_VERSION="$(jq -er .version package.json)" .)
docker pull postgres:16.16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d
bash test/rehearsal/image.sh "$image"
```

Use the resulting image ID (`$image`) as `BF_IMAGE` in the [installation guide](docs/installation.md).

### Local development

**Warning.** The relay sends real messages even in dry-run. Use dedicated bots and private channels with matching access.

For a source checkout, configure a private `.env` using the [example](.env.example).
Run `docker compose -f docker-compose-dev.yml up` to build the bridge and start a private PostgreSQL service with development credentials.
To run without Compose, configure a fresh PostgreSQL database in `.env`. Run `pnpm start` for the bridge.
Use `task dev:bot` for hot reload. Both commands apply pending base migrations on startup.

## Container images

The [publishing workflow](.github/workflows/image.yml) targets Linux amd64 and pushes to `ghcr.io/bonztm/bananafederation`.

- Pushes to `main` publish `edge` and `sha-<first seven commit hex digits>`.
- Published releases use the release tag without its leading `v` (for example, `v1.2.3` becomes `1.2.3`). Only stable releases also update `latest`.
  The names `edge`, `latest` and the prefix `sha-` are reserved.
- Manual runs publish only `sha-<first seven commit hex digits>`.

`edge` is an unreleased build of `main`. Publishing runs independently of the [verification workflow](.github/workflows/code-quality.yml).
Before deploying it, confirm that verification passed for the same commit.

## Releases

A release is a GitHub release on a verified commit of `main`. Use the version as the tag, without a leading `v` (for example, `1.2.3`).

### Prepare a release

Prepare the release in one pull request.

1. Set the version in [package.json](package.json), [dashboard/package.json](dashboard/package.json) and the `APP_VERSION` default in the [Dockerfile](Dockerfile).
2. In the [changelog](CHANGELOG.md), move the entries under `Unreleased` to a heading with the version and the date. Keep an empty `Unreleased` heading.
3. Write `docs/release-notes/RELEASE_NOTES_<version>.md`. Use the [1.0.0 notes](docs/release-notes/RELEASE_NOTES_1.0.0.md) as an example.
4. In the notes, flag every migration, installer change and other risk that needs the [upgrade checks](docs/upgrade-checks.md). Operators run those checks only when the notes flag a risk.
5. The notes also become the GitHub release description. Use full links that name the release tag.
6. Update the version in the [README](README.md#get-started).
7. Run `corepack pnpm run verify`.

### Publish a release

**Warning.** Publishing pushes a public image tag immediately. A stable release also moves `latest`.

1. Merge the pull request. Wait for the [verification workflow](.github/workflows/code-quality.yml) to pass on the merge commit.
2. Create a draft GitHub release on that commit. Use the version as the tag and the title. Use the release notes as the description.
3. Mark the release as a pre-release if it must not move `latest`.
4. Publish the release.
5. Check that the [publishing workflow](.github/workflows/image.yml) run succeeds. Its summary lists each image reference with its digest.

## Adding a module

Use [name-sync](src/modules/name-sync/module.ts) as an example of a hosted feature.
Steps that mention a specific dependency apply only if the feature needs it.

1. Pin the expected behavior in [module tests](test/modules/).
2. Add the switch and typed configuration through the [settings procedure](#adding-a-setting).
3. Update `lowerModules` in [boundaries.test.ts](test/architecture/boundaries.test.ts) only if the new module imports another module or another module imports it.
4. Include the new barrel in that test's import restrictions.
5. Implement [FeatureModule](src/core/modules/host.ts) in `src/modules/<feature>/module.ts` with a unique name, `start` and `stop`.
6. Wrap live listeners with the supplied [boundary](src/core/modules/isolation.ts).
7. Release listeners, timers and owned resources in `stop`.
8. Export the factory and public types from the folder's `index.ts`.
9. Declare any new dependencies in [ModuleDeps or BridgePorts](src/wiring/modules.ts).
10. Supply new shared inputs in [bootstrap.ts](src/wiring/bootstrap.ts) or concrete service adapters in [moduleRuntime.ts](src/wiring/moduleRuntime.ts).
11. Add the registration to [moduleRegistrations](src/wiring/modules.ts) in the required start order.
12. Update the ordered keys and switch cases in [modules.test.ts](test/wiring/modules.test.ts).

**Warning.** A privileged Discord subscription can prevent login if the bot lacks permission.
Check the [bot setup](docs/installation.md#configure-the-bots) before requesting one.

13. Add conditional [intents and partials](src/core/modules/intents.ts) if needed.
    Intents select gateway events. Partials let handlers receive incomplete objects for uncached data.
14. Register optional Discord commands in [commands.ts](src/wiring/commands.ts) with a migration-failure response.
    Register base relay commands in [discordEvents.ts](src/wiring/discordEvents.ts) and [fluxerEvents.ts](src/wiring/fluxerEvents.ts).
15. Add a [module migration](#adding-a-migration) for persistent schema changes.
16. Document write permissions and recovery in [operations](docs/operations.md#write-boundaries).
17. Cover disabled, failed and stopping states in [wiring](test/wiring/) and [host tests](test/core/modules/host.test.ts).
18. Test the module flags in [modules.test.ts](test/core/config/modules.test.ts).
19. If storage needs a startup check, follow the archive example in [main.ts](src/main.ts) before database initialization.
20. Run the [checks](#testing) for the affected paths.

### Adding a setting

1. Define its input, validation and default in [config.ts](src/core/config/config.ts).
2. Map it to the runtime output there.
3. Extend [ModulesConfig](src/core/config/modules.ts) for a module field or [env.ts](src/core/config/env.ts) for a new top-level export.
4. Add supported file-backed secrets to `secrets`.
5. Record the reader, defaults, invalid cases and file support in [settings.ts](test/core/config/settings.ts).
6. Update the full input fixture in [config.test.ts](test/core/config/config.test.ts).
7. Document the setting in [.env.example](.env.example) and [configuration](docs/configuration.md).
8. Run [settings.test.ts](test/core/config/settings.test.ts) and the parser tests.

### Adding a migration

1. Choose the ledger that owns the data.
2. Add the next numbered TypeScript file beside the highest number in [base migrations](src/core/db/migrations/) or [module migrations](src/core/db/moduleMigrations/).
3. Implement `up` and `down` using the neighboring migration's query interface.
4. For a module migration, import the file in [moduleMigrator.ts](src/core/db/moduleMigrator.ts).
5. Append its name, `up` and `down` to `MIGRATIONS` there.
   The base migrator discovers files matching its own extension automatically.
6. Update affected [models](src/core/db/models/index.ts) or [module table definitions](src/core/db/schema.ts).
7. Update the module list in [addon-tables.test.ts](test/integration/addon-tables.test.ts) for a new module migration.
8. Verify the [Compose rehearsal](test/rehearsal/compose.mjs) applies all registered module migrations on first startup and none on restart.
9. For a base migration, update the expected names in [migrator tests](test/core/db/migrator.test.ts) and add explicit imports and calls where needed in [links](test/integration/links.test.ts), [history resolution](test/integration/history-resolution.test.ts) and [catch-up store cases](test/modules/relay/catch-up-store-cases.ts).
10. For a new base migration, update the expected count in the [archive rehearsal](test/rehearsal/archive.ts), which discovers compiled files.
11. Test a fresh database and a populated upgrade in [integration](test/integration/).
12. Check a second startup for pending work using the [image rehearsal](test/rehearsal/image.sh).

## Testing

Use only synthetic IDs in test fixtures. Never paste IDs, names or content from a real community.

Both [local startup methods](#local-development) record migration names ending in `.js`.
Run `pnpm --dir dashboard dev` in another terminal for the [development UI](dashboard/package.json).
In production, [Express](src/modules/web/app.ts) serves `dashboard/dist` with `BF_ENABLE_WEB_DASHBOARD=true`, a required `BF_SESSION_SECRET` and [BF_WEB_PORT](src/core/config/config.ts) (default 9092).

Before splitting or changing code, capture the current behavior in a focused test.
For a bug, add a failing case for the expected result first. Test order is a review convention.
Run one file with `node --import tsx --test <file>`.
Select a case with `node --import tsx --test --test-name-pattern='pattern' <file>`.

| Check                                                                                          | Command                                                         |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| [Core](test/core/), [modules](test/modules/), [wiring](test/wiring/) and architecture | `corepack pnpm test`                                            |
| [Import boundaries](test/architecture/boundaries.test.ts) alone                             | `node --import tsx --test test/architecture/boundaries.test.ts` |
| [Test types](tsconfig.test.json)                                                            | `corepack pnpm run typecheck:test`                              |
| [Server build](package.json)                                                                | `corepack pnpm run build`                                       |
| [Full package verification](package.json), excluding integration and image checks           | `corepack pnpm run verify`                                      |

[Task](Taskfile.yml) provides [development](Taskfile.dev.yml) and [production](Taskfile.prod.yml) shortcuts.
`task dev:install` installs dependencies. `task prod:build` builds the server and dashboard.
The Taskfiles define no test targets.

**Warning.** Integration tests drop databases. Use a disposable PostgreSQL 16 instance. The installer tests require the PostgreSQL client (`psql`) on PATH.

1. Set `BF_TEST_POSTGRES_URL` to the disposable instance.
2. Run `corepack pnpm run test:integration`.
3. Check that zero tests skipped. [Link tests](test/integration/links.test.ts), for example, skip without the URL.

For the [image rehearsal](test/rehearsal/image.sh), follow the [isolated build](#build-an-isolated-candidate).
It supplies the local image ID and pinned PostgreSQL image.
Run `bash test/rehearsal/image.sh "$image"` with that ID.
The [script](.github/scripts/check-image-credentials.sh) checks that the image contains no credentials.
The rehearsal runs [Compose](test/rehearsal/compose.sh) on internal networks.

### Function size

Keep hand-written server functions at or below 60 physical lines, including the declaration and closing line.
This is a review rule. Neither [ESLint](eslint.config.mts) nor the architecture test enforces it.

### Synthetic archive restore rehearsal

Use Linux, a local Docker daemon with bind mounts under `/tmp`, the cached [PostgreSQL fixture image](test/rehearsal/archive-restore.sh), Bash, jq, age, age-keygen, tar, coreutils and ShellCheck. Install the project dependencies first. Run from the repository root.

~~~sh
corepack pnpm run build
shellcheck test/rehearsal/archive-restore.sh
timeout 180 bash test/rehearsal/archive-restore.sh
~~~

The [rehearsal](test/rehearsal/archive-restore.sh) creates two disposable PostgreSQL clusters in sequence. They use Unix sockets with container networking disabled. It encrypts two database and file captures with a temporary test key. It stops the source before restoring. Use only the supplied [synthetic fixture](test/rehearsal/archive.ts).

The final capture must match the independent digest of ordered archive rows, opt-outs and both migration ledgers. Check for five messages including one redaction, four stored references, three verified blobs and cursor 14. The older matched pair passes file verification but fails the final digest comparison. Mixed captures, missing files and same-size corruption must fail verification. This test excludes off-host recovery, real credentials and platform traffic.

## History rehearsal

**Warning.** Use an empty, disposable PostgreSQL cluster. The integration suite drops named databases and creates roles. It can report skipped tests if the URL is missing.

The [history rehearsal](test/integration/history-rehearsal.ts) runs with 100 synthetic records in the integration suite. For a larger rehearsal, set `BF_TEST_POSTGRES_URL` to the disposable cluster. Run the following command without another integration suite using that cluster.

~~~sh
BF_TEST_HISTORY_SCALE=1 timeout 120 node --import tsx --test --test-name-pattern='upgrades populated' test/integration/history-resolution.test.ts
~~~

The larger test seeds 500,000 deliveries at migration 00019 and checks the upgrade, a second startup, delivery IDs, hashes, and reservation settlement. `exclusiveUpperMs` spans the first table alteration through commit acknowledgement. It includes client overhead and any lock wait. `migrationMs` also includes validation and migration bookkeeping. Measure storage latency, concurrent writes and actual gateway behavior separately.

## Documentation

Keep the former name within the exceptions in the [brand check](.github/scripts/check-brand.mjs). Run `node .github/scripts/check-brand.mjs`.
Keep the rotation heading, outcome rows and rollback block in [operations](docs/operations.md#rotate-a-fluxer-webhook-token) synchronized with the [rotation test](test/modules/fluxer-db/rotation.test.ts). Use synthetic examples.
To add or drop a verified Fluxer release, follow [Record a release](docs/compatibility.md#record-a-release). The [compatibility test](test/architecture/fluxer-compatibility.test.ts) keeps the list, the matrix and the README in step.
