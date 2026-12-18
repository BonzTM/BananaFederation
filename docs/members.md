# Member guide

You can chat from Discord or Fluxer without linking your accounts. Ask a server admin which channels connect the two.

## What the bridge does with your messages

People in the other channel can see your messages and files. Edits and deletions can reach both sides. Your server may also keep a private archive of Discord conversations.

## Link your accounts

**Warning.** Your Discord nickname, roles, bans and timeouts can follow you to Fluxer. If your server uses [message ownership](#if-your-server-uses-message-ownership), past and future messages can appear under your Fluxer name without another question. Never share your code.

1. Send `link` privately to the bot on either platform.
2. Within ten minutes, send `link <code>` to the bot on the other platform.
3. Check the account shown in the first conversation.
4. Reply `yes` only if both accounts are yours.

<a id="dm-commands"></a>
## Commands you can send the bot

Send these to the bot in a direct message. Do not add `!b`. They work only if your server has account linking turned on.

| Send | What happens |
|---|---|
| `help` | The bot lists these commands. |
| `link` | You get a code. Send `link <code>` on the other platform. |
| `yes` or `no` | Confirm or cancel a link. |
| `unlink` | The bot disconnects your accounts. The bridge tries to remove roles it added. Messages already in your name stay yours. |
| `history-optout` | The bot hides your name, picture and text the next time it brings over old messages. |
| `history-optin` | Old messages are copied with your name again. |
| `edit <message-id> <new text>` | The bot edits one of your older messages on Fluxer. |
| `delete <message-id>` | The bot deletes one of your older messages on Fluxer. |

The last four work if your server brings older Discord messages into Fluxer. Send them on Discord or from your linked Fluxer account. For `edit` and `delete`, use the message ID on Fluxer.

The bot answers up to ten messages from you per minute.

## Hide your name in imported history

Send `history-optout`. This leaves live chat and messages already on Fluxer alone. The bridge also stops transferring messages to your account. It hides your text in the archive and removes links to your files. Shared files and details such as dates can remain.

## If your server uses message ownership

**Warning.** Deleting a message on Fluxer can also delete the Discord original. Fluxer includes these messages when you delete all your messages.

You can edit and delete messages the bridge puts in your name. They use your Fluxer name and picture, even if your Discord name changes. The profile card and author menu still show the bridge. Your Fluxer edits stay there until another Discord edit replaces them.

On forum and media posts you started, you can rename, archive, lock and tag the post. These changes can reach Discord if your server allows them and has not paused updates. Unlocking and changing restricted tags need moderator permission.

## Ask for your data or its deletion

Contact a server admin privately. Say which account and messages you mean. See [privacy](privacy.md) for what can remain.
