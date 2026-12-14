#!/usr/bin/env bash
set -euo pipefail

LABEL="com.bobh.t3-web-push-watcher"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WATCHER_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
PLIST_PATH="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_DIR="$HOME/Library/Logs/t3-web-push-watcher"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
INTERVAL_MS="${INTERVAL_MS:-2000}"
LOG_LEVEL="${T3_WEB_PUSH_LOG_LEVEL:-info}"

# Keep replacement text literal in xml_escape on Bash 5.2+.
shopt -u patsub_replacement 2>/dev/null || true

expand_path() {
  local value="$1"
  if [[ "$value" == "~/"* ]]; then
    printf '%s/%s' "$HOME" "${value#"~/"}"
  else
    printf '%s' "$value"
  fi
}

xml_escape() {
  local value="$1"
  value="${value//&/&amp;}"
  value="${value//</&lt;}"
  value="${value//>/&gt;}"
  value="${value//\"/&quot;}"
  value="${value//\'/&apos;}"
  printf '%s' "$value"
}

if [[ -z "$NODE_BIN" ]]; then
  echo "error: Node.js was not found on PATH. Install Node.js 20+ or set NODE_BIN." >&2
  exit 1
fi

if ! "$NODE_BIN" -e 'const major = Number(process.versions.node.split(".")[0]); process.exit(major >= 20 ? 0 : 1)'; then
  echo "error: Node.js 20 or newer is required (found $("$NODE_BIN" --version))." >&2
  exit 1
fi

CONFIG_PATH="$(expand_path "${T3_WEB_PUSH_CONFIG:-$HOME/.config/t3-web-push/config.json}")"
STATE_PATH="$(expand_path "${T3_WEB_PUSH_STATE:-$(dirname "$CONFIG_PATH")/state.json}")"

if [[ ! -f "$CONFIG_PATH" ]]; then
  echo "warning: no watcher config at $CONFIG_PATH" >&2
  echo "         run configure-push and pair before the agent can watch anything." >&2
fi

if [[ ! -f "$WATCHER_DIR/src/cli.mjs" ]]; then
  echo "error: $WATCHER_DIR/src/cli.mjs not found." >&2
  exit 1
fi

mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR"
chmod 700 "$LOG_DIR"

cat > "$PLIST_PATH" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$(xml_escape "$LABEL")</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml_escape "$NODE_BIN")</string>
    <string>$(xml_escape "$WATCHER_DIR/src/cli.mjs")</string>
    <string>run</string>
    <string>--interval-ms</string>
    <string>$(xml_escape "$INTERVAL_MS")</string>
    <string>--log-level</string>
    <string>$(xml_escape "$LOG_LEVEL")</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$(xml_escape "$WATCHER_DIR")</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>Umask</key>
  <integer>63</integer>
  <key>StandardOutPath</key>
  <string>$(xml_escape "$LOG_DIR/watcher.log")</string>
  <key>StandardErrorPath</key>
  <string>$(xml_escape "$LOG_DIR/watcher.error.log")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>T3_WEB_PUSH_CONFIG</key>
    <string>$(xml_escape "$CONFIG_PATH")</string>
    <key>T3_WEB_PUSH_STATE</key>
    <string>$(xml_escape "$STATE_PATH")</string>
    <key>T3_WEB_PUSH_LOG_LEVEL</key>
    <string>$(xml_escape "$LOG_LEVEL")</string>
  </dict>
</dict>
</plist>
PLIST

chmod 644 "$PLIST_PATH"

UID_VALUE="$(id -u)"
launchctl bootout "gui/$UID_VALUE" "$PLIST_PATH" >/dev/null 2>&1 || true
launchctl bootout "gui/$UID_VALUE/$LABEL" >/dev/null 2>&1 || true

if ! launchctl bootstrap "gui/$UID_VALUE" "$PLIST_PATH" >/dev/null 2>&1; then
  launchctl load -w "$PLIST_PATH"
fi

launchctl enable "gui/$UID_VALUE/$LABEL" >/dev/null 2>&1 || true
launchctl kickstart -k "gui/$UID_VALUE/$LABEL" >/dev/null 2>&1 || true

echo "Installed $LABEL"
echo "  plist:  $PLIST_PATH"
echo "  logs:   $LOG_DIR/watcher.log"
echo "          $LOG_DIR/watcher.error.log"
echo "  config: $CONFIG_PATH"
echo
echo "Check it with: launchctl print gui/$UID_VALUE/$LABEL | head -40"
echo "Tail logs with: tail -f \"$LOG_DIR/watcher.log\""
