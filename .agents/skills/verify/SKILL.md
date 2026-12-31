---
name: verify
description: Prove a change to BananaFederation by running the built bridge between a local Discord stand-in and a local Fluxer stand-in, as an admin and members use it. Use before a commit that changes behavior, when asked to verify the bridge, or to reproduce a relay bug. Tests alone are not this proof.
---

# Verify BananaFederation

The gate proves the code. This skill proves the program: `dist/main.js` with a real PostgreSQL and both gateways connected.

## Safety rules

- Never give a run a real bot token, a real Fluxer address or a real database. The driver passes only its own settings and ignores your shell and `.env`.
- Use synthetic names and messages.

## 1. Run the driver

```bash
EVIDENCE_DIR="$(mktemp -d)" corepack pnpm run verify:runtime
```

It needs Docker and installed dependencies, and takes about 10 seconds. It compiles the bridge, starts PostgreSQL and both [stand-ins](../../../test/runtime/platforms.mjs), links the servers with `!b link`, relays messages in both directions, stops the bridge, and checks recovery. Each line is `PASS` or `FAIL`. Exit 2 means that nothing was proven.

## 2. Drive the change itself

The driver covers linking and the base relay. Find the row of the change:

| Feature | How a person reaches it | What proves it | In the driver |
|---|---|---|---|
| servers and channels | `!b link`, `!b link accept`, `!b link confirm` | both channels have one webhook, and a member without the right is refused | yes |
| messages, edits, deletions | writing in a linked channel | one copy with the sender's name. It changes and disappears with the original | yes |
| recovery | writing while the bridge is down | the message arrives once after the start | yes |
| replies, files, stickers, embeds | the same channel | the copy shows it. Add the message shape to the stand-in | no |
| unlink, list, stats, autolink | `!b unlink`, `!b list`, `!b stats`, `!b autolink` | the answer, and no copy after an unlink | no |
| dashboard | the browser, `BF_ENABLE_WEB_DASHBOARD=true` | the page and its error state. `test/rehearsal/image.mjs` covers login redirects and cookies | no |
| server sync, threads, history, identity, archive | `BF_ADDONS_ENABLED=true` and the switch | integration tests cover the storage. The stand-in lacks most of these routes | no |
| name sync, ownership | Fluxer's own database | the check of the `fluxer-upgrade` procedure on a copy | no |

- Put a new check into [verify.mjs](../../../test/runtime/verify.mjs) when the change is in the base relay. The last check fails when the bridge calls a route that the stand-in lacks. Then add the route from the library source or the platform documentation, not from a guess.
- `corepack pnpm run verify:runtime --keep` links the channels and stays up.
- The stand-ins do not check permissions of the bot, rate limits or content rules. A pass is no proof for them. They need [private channels on the real platforms](../../../docs/installation.md#start-and-link), and the owner does that.

## 3. Compare with the base

For a bug fix, show the failure first. Build the base commit in a second worktree and run this driver with `APP_DIR=<that worktree>`. When you add a check, break the bridge in a copy and see the check fail.

## Report

Give a table with the claim, the check, the result on the base, the result on the change and the evidence file. End with "Not verified:" and the reasons. Write "none" if there are none.
