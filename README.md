# OpenClaw iMessage Skill

Native macOS iMessage integration for [OpenClaw](https://github.com/openclaw/openclaw) using AppleScript and SQLite polling. Normal send/receive runs from a single `native-applescript.mjs` file; optional tapbacks can use external `imsg` or BlueBubbles.

## What's Inside

- **native-applescript.mjs** — The complete iMessage backend: sends via AppleScript, receives via SQLite polling, implements `imsg rpc`-compatible JSON-RPC over stdio plus newer action commands (`status`, `tapback`, `send-rich`, `send-attachment`)
- **setup.sh** — One-command installer that configures `openclaw.json`
- **client-native.mjs** — Standalone AppleScript client (for custom integrations)
- **convert-heic.sh** — HEIC → JPEG conversion (uses `sips`, ImageMagick fallback)
- **examples/** — Working send/receive examples
- **SKILL.md** — Full documentation for OpenClaw agent use

## Quick Start

### 1. Clone and install

```bash
git clone https://github.com/molty-bot/openclaw-imessage.git ~/.openclaw/skills/imessage
```

### 2. Run setup

```bash
~/.openclaw/skills/imessage/setup.sh
```

This configures `openclaw.json` with:
- `channels.imessage.cliPath` → `native-applescript.mjs`
- `channels.imessage.dbPath` → `~/Library/Messages/chat.db`
- `channels.imessage.includeAttachments` → `true`
- `dmPolicy` → `open` by default (override with `--dm-policy allowlist`)

For restricted access (recommended for personal use):

```bash
~/.openclaw/skills/imessage/setup.sh --dm-policy allowlist
```

Then add your number to `channels.imessage.allowFrom` in `openclaw.json`.

### 3. Grant macOS Permissions

**System Settings → Privacy & Security:**
- **Full Disk Access** → Enable for Terminal.app (needed to read `chat.db`)
- **Accessibility** → Enable for Terminal.app (needed for AppleScript sending)

### 4. Restart OpenClaw

```bash
openclaw gateway restart
```

### 5. Test

```bash
# Send a test message
cd ~/.openclaw/skills/imessage/examples
node send-message.mjs "+1234567890" "Hello from OpenClaw"

# Watch for incoming messages
node receive-messages.mjs
```

## How It Works

OpenClaw spawns `native-applescript.mjs rpc` as a child process and communicates via JSON-RPC over stdio:

1. **Sending** — AppleScript tells Messages.app to send (text + attachments)
2. **Receiving** — SQLite polling on `chat.db` detects new messages and rich attachment metadata, emits them as JSON-RPC notifications
3. **Reactions** — Tapbacks route through external `imsg` when the private bridge is available, or through BlueBubbles when configured
4. **State** — Poll position and recent message IDs are saved to `~/.openclaw/imessage-poll-state.json` so restarts don't reprocess old messages

### Supported RPC methods

| Method | Description |
|--------|-------------|
| `send` | Send text/media to a handle or chat |
| `chats.list` | List recent chats |
| `watch.subscribe` | Start polling for new messages |
| `watch.unsubscribe` | Stop polling |

## Configuration Reference

After running `setup.sh`, your `openclaw.json` will contain:

```json5
{
  "channels": {
    "imessage": {
      "enabled": true,
      "cliPath": "~/.openclaw/skills/imessage/native-applescript.mjs",
      "dbPath": "~/Library/Messages/chat.db",
      "service": "auto",
      "includeAttachments": true,
      "dmPolicy": "allowlist",       // or "open", "pairing", "disabled"
      "allowFrom": ["+1234567890"],  // your number(s) when using allowlist
      "groupPolicy": "allowlist",    // control group chat access
      "groupAllowFrom": []           // allowed group senders
    }
  }
}
```

## Features

✅ Send text messages
✅ Send images and files
✅ Receive messages in real-time (SQLite polling)
✅ Attachment ingestion with media placeholders and metadata
✅ HEIC → JPEG and CAF → M4A inbound conversion
✅ Optional tapbacks/reactions via `imsg` or BlueBubbles
✅ Group chat detection and routing
✅ Duplicate message prevention
✅ Poll state persistence across restarts
✅ No external CLI dependency for normal messaging
✅ Compatible with OpenClaw's `imsg rpc` protocol

### Optional BlueBubbles reactions

```bash
export OPENCLAW_IMESSAGE_BLUEBUBBLES_URL="http://127.0.0.1:1234"
export OPENCLAW_IMESSAGE_BLUEBUBBLES_PASSWORD="your-server-password"
```

Then check:

```bash
~/.openclaw/skills/imessage/native-applescript.mjs status --json
```

Agents should only promise or call tapback actions when `status --json` reports reaction support available. If the native backend reports `advanced_features: false` and BlueBubbles is not configured, tapbacks are unavailable and the agent should answer with a normal text reply instead.

### Direct reply behavior

For iMessage DMs and tiny status checks, configure the receiving agent to send the visible reply first and stop unless deeper work was requested. The poller also retries inbound notifications for a bounded window when OpenClaw is busy, using the same message id so accepted duplicates dedupe safely.

Recent inbound message IDs are persisted with the poll state, so an iMessage channel restart does not replay an already handled direct message. The startup lookback defaults to 60 seconds; set `OPENCLAW_IMESSAGE_INITIAL_LOOKBACK_SECONDS` only if you intentionally need a wider cold-start catch-up window.

## Troubleshooting

| Problem | Fix |
|---------|-----|
| "Operation not permitted" | Grant Full Disk Access to your terminal app |
| "Messages got an error" | Grant Accessibility permission |
| Messages not appearing | Check Messages.app is signed in and working |
| HEIC images not converting | `brew install imagemagick` (optional fallback) |
| Gateway runs as LaunchAgent | Grant Full Disk Access to `node` binary too |

## Links

- [OpenClaw](https://github.com/openclaw/openclaw)
- [OpenClaw iMessage docs](https://docs.openclaw.ai/channels/imessage)
- [OpenClaw Discord](https://discord.com/invite/clawd)
- [ClawHub](https://clawhub.com)
