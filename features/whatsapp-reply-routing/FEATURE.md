# WhatsApp reply routing

Flitterbot has one workspace, one default agent and one linked WhatsApp account. `~/.flitterbot/whatsapp/config.json` controls access through `allowedJids`, an array of phone numbers or WhatsApp IDs. The paired phone can use self-chat independently. An empty list blocks other senders. Every authorized sender can direct work in every swimlane. Authorization controls entry, not ownership.

## Access and history

- `config/documents.ts` migrates legacy settings once on startup or installation. It preserves an explicit list, otherwise imports the default user's IDs (or the sole user's IDs) and keeps the pairing number separate. Other profiles do not gain workspace-wide access. It leaves current files alone.
- `whatsapp/config.ts` accepts only the current schema. `allowedJids` contains international phone numbers, phone JIDs (`@s.whatsapp.net`), numeric linked IDs (`@lid`) or group IDs (`@g.us`). Numbers normalize to phone JIDs. Entries are deduplicated. The pairing number grants access without an extra list entry.
- `whatsapp/receive.ts` checks the chat and, for groups, the participant. Linked-device messages qualify only in a verified self-chat. The linked account’s phone and LID share the paired chat identity. The control surface checks the chat again on admission. The daemon checks it before sending.
- `blackboard/swimlanes.ts` and `swimlanes/swimlane-manager.ts` replace all previous defaults with one default on startup or reset, transferring active managed sessions without moving history. New rows and API summaries use `default_user`. Historical owner labels remain in SQLite but do not affect routing, ordering, or reopening work. Browser preferences use the same default identity.

## Turn and delivery

```text
swimlanes/pi-subscribe.ts: agent_end → completed assistant message
runtime.ts: settled queue item → messages(id, swimlane_id) → daemon send
whatsapp/daemon.ts: reserve Baileys ID → sendMessage → sent → delivered
```

Automatic replies display `*[swimlane-name]*`. The label is not an input filter: the daemon recognizes its own echoes by reserved message ID. The queue carries only the originating chat JID through delegation. Turns from different chats do not coalesce or steer each other. Web turns and intermediate tool events do not send WhatsApp replies. A manual `flitterbot-wa send` targets one authorized chat via `--to` or the pairing number.

`whatsapp_messages.assistant_message_id` references the exact answer, even when two answers are identical or the transmitted text is truncated. Schema v28 leaves historical links null. A unique reservation per answer and chat prevents duplicate sends on command replay. The runtime retries connection failures, not ambiguous timeouts. Direct and group receipts can arrive before the send call returns.

## Reply

```text
whatsapp/receive.ts: extractReply → authored text or caption + images + contextInfo.stanzaId
routes/message.ts → blackboard/query-whatsapp.ts: resolveWhatsAppReply
  one sent or delivered answer in this chat → original swimlane, no inference
  no usable match → shared web/WhatsApp classifier → matched swimlane or default
```

The receiver ignores `contextInfo.quotedMessage` and rejects cross-chat references. Targets must be managed, accepting messages and neither crashed, closed nor closing. The runtime checks availability after classification. Only a verified `reply_to_message_id` persists on the inbound message; the quoted WhatsApp ID is transient.

The daemon suppresses concurrent forwards of the same chat/message pair. The control surface claims the pair and persists the conversation entry in one SQLite transaction. Failed admission rolls back. A retry after a lost HTTP acknowledgement sees the committed receipt.

## Images

The receiver authorizes and deduplicates before downloading. `whatsapp/image.ts` uses Baileys to download and decrypt a photo or image document, retries expired media once via the linked socket, checks the supplied SHA-256 digest and enforces a 16 MiB limit. It accepts JPEG, PNG, WebP and GIF. View-once and quoted media stay out of the pipeline.

The control surface uses the same `{ data, mimeType }` attachments as the web client. Captionless photos are valid. When classification is needed, the router sends the new images to a vision-capable model. A text-only classifier gets `<image received>` instead. Unresolved replies add `<reply to WhatsApp message>` only to classifier input. Explicit web destinations and verified WhatsApp replies skip classification.

Pi receives the attachments on prompts and steering. Normal delegation carries the current turn's admitted images to a new or existing swimlane; `skipUserMessage` excludes them. The transcript holds the images for the web timeline. SQLite holds the authored text and delivery references, not base64 or synthetic classifier markers.
