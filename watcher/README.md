# T3 Web Push Watcher

A small macOS daemon that watches one or more T3 Code environments over HTTP and sends
notifications to the T3 web-push server when a thread needs approval, needs input, finishes a
run, or fails.

It is plain Node.js ESM with **zero npm dependencies**. Only the built-in `fetch`, `node:fs`,
`node:path`, `node:os`, and the Node test runner are used.

## Requirements

- Node.js 20 or newer
- A reachable T3 Code environment (Mac Desktop or a Docker/remote environment)
- The push server this watcher was built for, exposing:
  - `POST /api/notify`
  - `GET /api/health`

## Quick start

```bash
cd watcher

# 1. Point the watcher at the push server.
node src/cli.mjs configure-push --url https://push.example.com --token-stdin

# 2. Pair the Mac T3 Desktop environment. The runtime file is re-read on every
#    poll, so Desktop port changes are picked up automatically.
node src/cli.mjs pair \
  --name "Mac T3 Desktop" \
  --runtime-file ~/.t3/userdata/server-runtime.json \
  --token-stdin

# 3. Pair a fixed-URL environment (for example the Claude Docker instance).
node src/cli.mjs pair \
  --name "Claude Docker" \
  --url http://127.0.0.1:17831 \
  --token-stdin

# 4. Verify everything.
node src/cli.mjs status

# 5. Run in the foreground.
npm start

# 6. Or install the LaunchAgent.
./scripts/install-launchagent.sh
```

`--token-stdin` reads the token until EOF, which keeps it out of shell history. Piping a token
from a password manager works well:

```bash
printf '%s' "$PAIRING_TOKEN" | node src/cli.mjs pair --name "Mac" --runtime-file ~/.t3/userdata/server-runtime.json --token-stdin
```

## Commands

```
configure-push --url <url> (--token <token> | --token-stdin)
pair --name <label> (--url <url> | --runtime-file <path>)
     (--token <pairingToken> | --token-stdin) [--label <label>]
run [--interval-ms 2000] [--once] [--log-level info]
status
test-push [--env <environmentId|name>] [--thread <threadId>] [--title <text>] [--body <text>]
```

All commands also accept `--config <path>`. The environment variables
`T3_WEB_PUSH_CONFIG`, `T3_WEB_PUSH_STATE`, and `T3_WEB_PUSH_LOG_LEVEL` are respected.

## Config

Default path: `~/.config/t3-web-push/config.json` (created with mode `0600`).

```json
{
  "version": 1,
  "push": {
    "url": "https://push.example.com",
    "adminToken": "...",
    "updatedAt": "2026-12-14T00:00:00.000Z"
  },
  "notifySubagents": false,
  "environments": [
    {
      "name": "Mac T3 Desktop",
      "environmentId": "environment-uuid",
      "environmentLabel": "Mac T3",
      "runtimeFile": "~/.t3/userdata/server-runtime.json",
      "accessToken": "...",
      "tokenType": "Bearer",
      "tokenExpiresAt": "2026-12-14T12:00:00.000Z",
      "scope": "orchestration:read",
      "enabled": true
    },
    {
      "name": "Claude Docker",
      "environmentId": "other-uuid",
      "environmentLabel": "Claude Docker",
      "url": "http://127.0.0.1:17831",
      "accessToken": "...",
      "tokenType": "Bearer",
      "tokenExpiresAt": "2026-12-14T12:00:00.000Z",
      "scope": "orchestration:read",
      "enabled": true
    }
  ]
}
```

`runtimeFile` may contain `{ "port", "host" }`, `{ "url" }`, `{ "baseUrl" }`, or an `origin`
fallback. It is read on every poll. `runtimeFile` takes precedence when both `runtimeFile` and
`url` are present.

## How polling works

For each enabled environment:

1. Resolve the current base URL (`runtimeFile` is re-read).
2. Renew the access token when it is within 10 minutes of expiry.
3. `GET /api/orchestration/shell` with `Authorization: Bearer <accessToken>`.
4. Diff the snapshot with the persisted per-thread state.
5. Send any notification events to `POST <push>/api/notify`.
6. Atomically persist state so a restart does not replay old events.

The first successful snapshot for an environment seeds a baseline and never notifies for
historical threads.

### Events

| Event | Trigger | Title prefix |
| --- | --- | --- |
| `approval` | New blocking `pendingRuntimeRequest` of an approval kind | `🔐 需要审批` |
| `secret` | New blocking request for a secret, credential, or auth refresh | `🔑 需要输入密钥` |
| `input` | New blocking user input, question, plan, link, or other request | `💬 等待回复` |
| `complete` | Active run transitions to idle/completed, or a new completed run appears | `✅ 任务完成` |
| `error` | New/changed `lastError`, or status becomes `failed`/`error` | `❌ 任务出错` |

Completion notifications include a preview of `thread.latestVisibleMessage.text` (trimmed to
about 140 characters). Completions are skipped when `latestRunQuiet` or
`latestRunBackgroundWake` is true, and delegated subagent threads are skipped unless
`notifySubagents` is true.

Deduplication keys:

- `(environmentId, threadId, latestRunId/latestRunCompletedAt)`
- `(environmentId, threadId, pendingRuntimeRequest.id)`
- `(environmentId, threadId, run key, error text/hash)`

State is stored in `~/.config/t3-web-push/state.json` with atomic writes.

## Notifications

`POST <pushServerUrl>/api/notify` with:

```http
Content-Type: application/json
X-Admin-Token: <adminToken>
```

```json
{
  "title": "✅ 任务完成 · Fix login",
  "body": "All tests pass.",
  "eventType": "complete",
  "environmentId": "environment-uuid",
  "environmentLabel": "Mac T3",
  "projectName": "Web App",
  "threadId": "thread-uuid",
  "tag": "t3w:environment-uuid:thread-uuid:complete:run:run-id"
}
```

Transient network errors, `408`, `425`, `429`, and `5xx` responses are retried twice with
short exponential backoff. Non-retryable errors are logged and the poll loop continues.

## Logs

The foreground CLI writes structured JSON lines. Tokens, secrets, authorization headers, and
credential fields are redacted by the logger.

LaunchAgent logs:

```
~/Library/Logs/t3-web-push-watcher/watcher.log
~/Library/Logs/t3-web-push-watcher/watcher.error.log
```

## LaunchAgent

```bash
./scripts/install-launchagent.sh   # installs ~/Library/LaunchAgents/com.bobh.t3-web-push-watcher.plist
./scripts/uninstall-launchagent.sh # unloads and removes the plist
```

The agent uses `RunAtLoad`, `KeepAlive`, and `ThrottleInterval`; config, state, and logs are left
in place when uninstalling.

## Tests

```bash
npm test
```

The suite covers baseline seeding, all event categories, quiet/background/subagent skipping,
restart dedupe, token exchange/renewal, dynamic runtime-file ports, shell snapshot parsing, and
push retries/headers/payloads.
