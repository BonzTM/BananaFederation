# AGENTS.md - BananaFederation

Rules for agents and reviewers. The [TypeScript handbook](https://github.com/BonzTM/coding-handbook/blob/main/typescript/AGENTS.md) governs what this file does not mention.

## Purpose

A bridge between a Discord server and a Fluxer community. It holds bot tokens, webhook tokens and private messages of real people, and some features write into Fluxer's own database.

## Live Data

- Never start the bridge with real tokens for a test. The relay sends real messages, even when add-ons run as dry-run.
- Never paste an ID, a name or a message of a real community into code, a fixture, a log or a pull request.
- Integration tests drop databases. Use a disposable PostgreSQL only.
- Do not copy a token or a webhook URL into evidence.

## Change Routing

[CONTRIBUTING.md](CONTRIBUTING.md) has the numbered steps for a [module](CONTRIBUTING.md#adding-a-module), a [setting](CONTRIBUTING.md#adding-a-setting) and a [migration](CONTRIBUTING.md#adding-a-migration). Follow them in order.

| Change | Start in | Also |
|---|---|---|
| what a message, edit or deletion does | `src/modules/relay/`, `src/wiring/*Events.ts` | both directions, and [message delivery](docs/architecture.md#message-delivery) |
| recovery after downtime | `src/modules/relay/catchUp/` | the restart checks of the runtime driver |
| a chat command | `src/modules/links/commands/` | the handlers of both platforms, `docs/commands.md` |
| imports between modules | `test/architecture/boundaries.test.ts` | [import rules](docs/architecture.md#import-rules) |
| Fluxer's database | `src/modules/fluxer-db/`, `deploy/fluxer-bridge.sql` | [compatibility](docs/compatibility.md) |
| an operator can see it | `CHANGELOG.md` under `Unreleased` | the page in `docs/` |

## Commands

| When | Command |
|---|---|
| while you work | `node --import tsx --test <file>` |
| before each commit | `corepack pnpm run verify` |
| for a change of behavior | `corepack pnpm run verify:runtime`, then the skill `.agents/skills/verify/SKILL.md` |
| for SQL or a migration | [`test:integration`](CONTRIBUTING.md#testing), with zero skipped tests |
| for the image or Compose files | [`test/rehearsal/image.sh`](CONTRIBUTING.md#build-an-isolated-candidate) |

## Proof

- Before you plan or change behavior, read `platform/process/change-spec.md` and `platform/process/agent-verification.md` of the [coding handbook](https://github.com/BonzTM/coding-handbook) from its `main` branch. A local checkout can be on another branch, so read the published text: `git -C ~/git/coding-handbook fetch -q origin && git -C ~/git/coding-handbook show origin/main:platform/process/change-spec.md`. Without a checkout, use `https://raw.githubusercontent.com/BonzTM/coding-handbook/main/<path>`.
- Each page ends with a reading key. CI rejects a pull request without the keys, the handbook commit and a complete proof section.
- A green gate proves the code, not the program. For a change of behavior, also run `corepack pnpm run verify:runtime`. Then drive the change itself with the skill `.agents/skills/verify/SKILL.md`.
- A risky change gets an independent review with the skill `.agents/skills/review-change/SKILL.md`.
