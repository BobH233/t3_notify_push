#!/usr/bin/env node

import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

import {
  createEmptyConfig,
  loadConfig,
  resolveConfigPath,
  saveConfig,
  setPushConfig,
  upsertEnvironment,
} from "./config.mjs";
import { createLogger } from "./logger.mjs";
import { PushClient } from "./pushClient.mjs";
import {
  DEFAULT_SCOPE,
  exchangePairingToken,
  fetchEnvironmentDescriptor,
  fetchShellSnapshot,
  readRuntimeFileBaseUrl,
  resolveEnvironmentBaseUrl,
  tokenExpiresAtFromNow,
  tokenExpiryMs,
} from "./t3Client.mjs";
import { expandHome, normalizeBaseUrl } from "./util.mjs";
import { runWatcher } from "./watcher.mjs";

const VERSION = "1.0.0";

const HELP = `t3-web-push-watcher ${VERSION}

Usage:
  t3-web-push-watcher <command> [options]

Commands:
  configure-push --url <url> (--token <token> | --token-stdin)
      Store the push server URL and admin token in the watcher config.

  pair --name <label> (--url <url> | --runtime-file <path>)
       (--token <pairingToken> | --token-stdin) [--label <label>]
      Exchange a T3 pairing token for an access token and add the environment.

  run [--interval-ms 2000] [--once] [--log-level info]
      Poll every enabled environment and forward notifications.

  status
      Check the push server, environment reachability, tokens, and shell access.

  test-push [--env <environmentId|name>] [--thread <threadId>]
            [--title <text>] [--body <text>]
      Send a test notification through the push server.

Options common to all commands:
  --config <path>   Override the config path.

Environment:
  T3_WEB_PUSH_CONFIG     Config file (default: ~/.config/t3-web-push/config.json)
  T3_WEB_PUSH_STATE      State file (default: <config dir>/state.json)
  T3_WEB_PUSH_LOG_LEVEL  debug | info | warn | error (default: info)

Tokens are never printed. Prefer --token-stdin so tokens stay out of shell history.`;

function parseArgs(argv) {
  const flags = {};
  const positional = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "--") {
      positional.push(...argv.slice(index + 1));
      break;
    }

    if (arg.startsWith("--")) {
      const withoutPrefix = arg.slice(2);
      const equalsIndex = withoutPrefix.indexOf("=");

      if (equalsIndex !== -1) {
        flags[withoutPrefix.slice(0, equalsIndex)] = withoutPrefix.slice(equalsIndex + 1);
        continue;
      }

      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[withoutPrefix] = next;
        index += 1;
      } else {
        flags[withoutPrefix] = true;
      }
      continue;
    }

    positional.push(arg);
  }

  return { flags, positional };
}

async function readStdin() {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text.trim();
}

async function resolveSecret(flags) {
  const useStdin = flags["token-stdin"] === true;
  const inline = typeof flags.token === "string" ? flags.token.trim() : null;

  if (useStdin && inline) {
    throw new Error("Use either --token or --token-stdin, not both");
  }
  if (useStdin) {
    const token = await readStdin();
    if (!token) throw new Error("No token was provided on stdin");
    return token;
  }
  if (inline) return inline;

  throw new Error("A token is required (use --token or --token-stdin)");
}

function configPathFromFlags(flags) {
  return flags.config ? expandHome(String(flags.config)) : resolveConfigPath();
}

function formatRemaining(ms) {
  if (!Number.isFinite(ms)) return "unknown";
  const absolute = Math.abs(ms);
  const minutes = Math.round(absolute / 60_000);

  if (ms <= 0) return `expired ${minutes}m ago`;
  if (minutes < 1) return "in <1m";
  if (minutes < 60) return `in ${minutes}m`;

  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 24) return `in ${hours}h ${rest}m`;

  return `in ${Math.floor(hours / 24)}d ${hours % 24}h`;
}

async function commandConfigurePush(flags) {
  const url = typeof flags.url === "string" ? flags.url : "";
  if (!url) throw new Error("configure-push requires --url");

  const adminToken = await resolveSecret(flags);
  const configPath = configPathFromFlags(flags);
  const config = (await loadConfig({ configPath })) ?? createEmptyConfig();

  setPushConfig(config, { url, adminToken });
  await saveConfig(config, { configPath });

  console.log(`Push server configured: ${config.push.url}`);
  console.log(`Config: ${configPath}`);

  const client = new PushClient({
    url: config.push.url,
    adminToken: config.push.adminToken,
    retryDelayMs: 0,
    timeoutMs: 3000,
  });

  try {
    const health = await client.checkHealth();
    if (health.ok) {
      console.log(`Push health: ok (HTTP ${health.status})`);
    } else {
      console.warn(`Push health: HTTP ${health.status} — the server is reachable but not healthy yet`);
    }
  } catch (error) {
    console.warn(`Push health: not reachable (${error.message})`);
  }

  return 0;
}

function environmentSource(flags) {
  const runtimeFile =
    typeof flags["runtime-file"] === "string" ? flags["runtime-file"].trim() : "";
  const url = typeof flags.url === "string" ? flags.url.trim() : "";

  if (runtimeFile && url) {
    throw new Error("Use either --url or --runtime-file, not both");
  }
  if (!runtimeFile && !url) {
    throw new Error("Provide --url or --runtime-file");
  }

  return { runtimeFile, url };
}

async function commandPair(flags) {
  const name = typeof flags.name === "string" ? flags.name.trim() : "";
  if (!name) throw new Error("pair requires --name");

  const pairingToken = await resolveSecret(flags);
  const source = environmentSource(flags);
  const baseUrl = source.runtimeFile
    ? readRuntimeFileBaseUrl(source.runtimeFile)
    : normalizeBaseUrl(source.url);
  const storedRuntimeFile = source.runtimeFile
    ? source.runtimeFile.startsWith("~")
      ? source.runtimeFile
      : resolve(source.runtimeFile)
    : null;

  const token = await exchangePairingToken(baseUrl, pairingToken);
  const descriptor = await fetchEnvironmentDescriptor(baseUrl);
  const now = new Date().toISOString();
  const configPath = configPathFromFlags(flags);
  const config = (await loadConfig({ configPath })) ?? createEmptyConfig();

  const environment = {
    name,
    environmentId: descriptor.environmentId,
    environmentLabel:
      (typeof flags.label === "string" && flags.label.trim()) ||
      descriptor.label ||
      name,
    ...(storedRuntimeFile ? { runtimeFile: storedRuntimeFile } : { url: baseUrl }),
    accessToken: token.access_token,
    tokenType: token.token_type,
    tokenExpiresAt: tokenExpiresAtFromNow(token.expires_in),
    scope: token.scope || DEFAULT_SCOPE,
    enabled: true,
    createdAt: now,
    updatedAt: now,
    lastPairedAt: now,
  };

  upsertEnvironment(config, environment);
  await saveConfig(config, { configPath });

  console.log(`Paired "${name}" (${descriptor.environmentId}).`);
  console.log(`Endpoint: ${baseUrl}`);
  console.log(`Token expires: ${environment.tokenExpiresAt}`);
  console.log(`Config: ${configPath}`);

  return 0;
}

async function commandRun(flags) {
  const intervalMs = flags["interval-ms"] === undefined ? 2000 : Number(flags["interval-ms"]);
  if (!Number.isFinite(intervalMs) || intervalMs < 250) {
    throw new Error("--interval-ms must be a number >= 250");
  }

  const logLevel =
    (typeof flags["log-level"] === "string" && flags["log-level"]) ||
    process.env.T3_WEB_PUSH_LOG_LEVEL ||
    "info";
  const logger = createLogger({ level: logLevel });
  const controller = new AbortController();

  const onSignal = (signal) => {
    if (controller.signal.aborted) {
      logger.warn("shutdown.forced", { signal });
      process.exit(130);
    }
    logger.info("shutdown.requested", { signal });
    controller.abort();
  };

  const onSigint = () => onSignal("SIGINT");
  const onSigterm = () => onSignal("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  try {
    logger.info("watcher.starting", {
      configPath: configPathFromFlags(flags),
      intervalMs,
      once: flags.once === true,
    });

    await runWatcher({
      configPath: configPathFromFlags(flags),
      intervalMs,
      once: flags.once === true,
      signal: controller.signal,
      logger,
    });

    logger.info("watcher.stopped");
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  }

  return 0;
}

async function commandStatus(flags) {
  const configPath = configPathFromFlags(flags);
  const config = await loadConfig({ configPath });
  if (!config) throw new Error(`No watcher config at ${configPath}`);
  if (!config.push?.url || !config.push?.adminToken) {
    throw new Error("Push server is not configured. Run `configure-push` first.");
  }

  let healthy = true;

  console.log(`Config: ${configPath}`);
  console.log(`Push:   ${config.push.url}`);

  try {
    const client = new PushClient({
      url: config.push.url,
      adminToken: config.push.adminToken,
      retryDelayMs: 0,
    });
    const health = await client.checkHealth();
    console.log(`        ${health.ok ? "ok" : "FAIL"} (HTTP ${health.status})`);
    if (!health.ok) healthy = false;
  } catch (error) {
    console.log(`        FAIL (${error.message})`);
    healthy = false;
  }

  if (config.environments.length === 0) {
    console.log("Environments: none configured");
    return 1;
  }

  for (const environment of config.environments) {
    const label = environment.name || environment.environmentId;
    console.log("");
    console.log(`Environment: ${label} (${environment.environmentId})`);

    if (environment.enabled === false) {
      console.log("  status:   disabled");
      continue;
    }

    let environmentHealthy = true;
    let baseUrl = null;

    try {
      baseUrl = resolveEnvironmentBaseUrl(environment);
      console.log(
        `  endpoint: ${baseUrl}${environment.runtimeFile ? " (runtime file)" : ""}`,
      );
    } catch (error) {
      console.log(`  endpoint: FAIL (${error.message})`);
      healthy = false;
      continue;
    }

    try {
      const descriptor = await fetchEnvironmentDescriptor(baseUrl);
      const labelMismatch =
        descriptor.environmentId !== environment.environmentId
          ? ` (config says ${environment.environmentId})`
          : "";
      console.log(
        `  env:      ok — ${descriptor.environmentId}${labelMismatch}`,
      );
      if (labelMismatch) environmentHealthy = false;
    } catch (error) {
      console.log(`  env:      FAIL (${error.message})`);
      environmentHealthy = false;
    }

    const expiry = tokenExpiryMs(environment.tokenExpiresAt);
    if (!environment.accessToken) {
      console.log("  token:    FAIL (no access token; run `pair` again)");
      environmentHealthy = false;
    } else if (expiry === null) {
      console.log("  token:    warning (expiry unknown)");
    } else {
      const remaining = expiry - Date.now();
      console.log(
        `  token:    ${remaining > 0 ? "ok" : "EXPIRED"} (${formatRemaining(remaining)})`,
      );
      if (remaining <= 0) environmentHealthy = false;
    }

    if (environment.accessToken && baseUrl) {
      try {
        const snapshot = await fetchShellSnapshot(baseUrl, environment.accessToken, {
          tokenType: environment.tokenType,
        });
        console.log(
          `  shell:    ok — ${snapshot.threads.length} thread(s), ${snapshot.projects.length} project(s)`,
        );
      } catch (error) {
        console.log(`  shell:    FAIL (${error.message})`);
        environmentHealthy = false;
      }
    }

    if (!environmentHealthy) healthy = false;
  }

  return healthy ? 0 : 1;
}

async function commandTestPush(flags) {
  const configPath = configPathFromFlags(flags);
  const config = await loadConfig({ configPath });
  if (!config) throw new Error(`No watcher config at ${configPath}`);
  if (!config.push?.url || !config.push?.adminToken) {
    throw new Error("Push server is not configured. Run `configure-push` first.");
  }

  let environment = null;
  if (typeof flags.env === "string" && flags.env.trim()) {
    const wanted = flags.env.trim();
    environment =
      config.environments.find(
        (entry) =>
          entry.environmentId === wanted ||
          entry.name === wanted ||
          entry.environmentLabel === wanted,
      ) ?? null;
    if (!environment) throw new Error(`Unknown environment: ${wanted}`);
  } else {
    environment =
      config.environments.find((entry) => entry.enabled !== false) ??
      config.environments[0] ??
      null;
  }

  const title =
    (typeof flags.title === "string" && flags.title) ||
    "✅ 任务完成 · 测试通知";
  const body =
    (typeof flags.body === "string" && flags.body) ||
    `来自 t3-web-push-watcher 的测试通知${environment ? `（${environment.name}）` : ""}`;

  const client = new PushClient({
    url: config.push.url,
    adminToken: config.push.adminToken,
  });

  const result = await client.send({
    title,
    body,
    eventType: "complete",
    environmentId: environment?.environmentId ?? "test-environment",
    environmentLabel: environment?.environmentLabel ?? "Test",
    projectName: "T3 Web Push",
    threadId:
      (typeof flags.thread === "string" && flags.thread) || "test-thread",
    tag: `t3w:test:${Date.now()}`,
  });

  console.log(`Test notification sent (HTTP ${result.status}).`);
  return 0;
}

export async function main(argv = process.argv.slice(2)) {
  const { flags, positional } = parseArgs(argv);
  const command = positional[0];

  if (flags.version === true || command === "version") {
    console.log(VERSION);
    return 0;
  }

  if (!command || command === "help" || flags.help === true || flags.h === true) {
    console.log(HELP);
    return command ? 0 : 1;
  }

  switch (command) {
    case "configure-push":
      return commandConfigurePush(flags);
    case "pair":
      return commandPair(flags);
    case "run":
      return commandRun(flags);
    case "status":
      return commandStatus(flags);
    case "test-push":
      return commandTestPush(flags);
    default:
      console.error(`error: unknown command "${command}"`);
      console.error("");
      console.log(HELP);
      return 1;
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(`error: ${error.message}`);
    process.exitCode = 1;
  }
}
