#!/usr/bin/env bash
set -euo pipefail

LABEL="com.bobh.t3-web-push-watcher"
PLIST_PATH="$HOME/Library/LaunchAgents/$LABEL.plist"
UID_VALUE="$(id -u)"

launchctl bootout "gui/$UID_VALUE/$LABEL" >/dev/null 2>&1 || true
launchctl bootout "gui/$UID_VALUE" "$PLIST_PATH" >/dev/null 2>&1 || true

if [[ -f "$PLIST_PATH" ]]; then
  launchctl unload -w "$PLIST_PATH" >/dev/null 2>&1 || true
  rm -f "$PLIST_PATH"
  echo "Removed $PLIST_PATH"
else
  echo "No plist at $PLIST_PATH"
fi

echo "Uninstalled $LABEL"
echo "Config, state, and logs were left in place:"
echo "  ~/.config/t3-web-push/"
echo "  ~/Library/Logs/t3-web-push-watcher/"
