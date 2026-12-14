import { rename } from "node:fs/promises";

import {
  loadConfig,
  loadState,
  resolveConfigPath,
  resolveStatePath,
  saveConfig,
  saveState,
} from "./config.mjs";
import { DiffEngine, createEmptyState } from "./diffEngine.mjs";
import { createLogger } from "./logger.mjs";
import { PushClient } from "./pushClient.mjs";
import {
  ensureFreshToken,
  fetchShellSnapshot,
  resolveEnvironmentBaseUrl,
  shouldRenewToken,
  tokenIsExpired,
} from "./t3Client.mjs";
import { delay } from "./util.mjs";

async function loadWatcherState(statePath, logger) {
  try {
    return await loadState({ statePath });
  } catch (error) {
    const backupPath = `${statePath}.corrupt-${Date.now()}`;
    try {
      await rename(statePath, backupPath);
      logger.warn("state.corrupt", { backupPath, error: error.message });
    } catch {
      logger.warn("state.corrupt", { error: error.message });
    }
    return createEmptyState();
  }
}

async function persistState(engine, statePath, logger) {
  try {
    await saveState(engine.exportState(), { statePath });
  } catch (error) {
    logger.error("state.save.failed", { error: error.message });
  }
}

async function pollEnvironment({
  environment,
  config,
  configPath,
  engine,
  pushClient,
  statePath,
  logger,
  signal,
  failures,
  renewalFailures,
  runtimeUrls,
  fetchImpl,
}) {
  const environmentId = environment.environmentId;
  const name = environment.name || environmentId;

  try {
    const baseUrl = resolveEnvironmentBaseUrl(environment);
    if (runtimeUrls.get(environmentId) !== baseUrl) {
      logger.info("environment.endpoint", {
        environmentId,
        name,
        baseUrl,
        source: environment.runtimeFile ? "runtimeFile" : "url",
      });
      runtimeUrls.set(environmentId, baseUrl);
    }

    if (!environment.accessToken) {
      throw new Error("No access token stored; run `pair` again for this environment");
    }

    let accessToken = environment.accessToken;
    let tokenType = environment.tokenType || "Bearer";

    const renewalBackoff = renewalFailures.get(environmentId);
    const renewalBlocked =
      Boolean(renewalBackoff) &&
      Date.now() < renewalBackoff.nextAttemptAt &&
      !tokenIsExpired(environment.tokenExpiresAt);

    if (shouldRenewToken(environment.tokenExpiresAt) && !renewalBlocked) {
      try {
        const renewed = await ensureFreshToken(baseUrl, environment, {
          fetchImpl,
          signal,
        });
        renewalFailures.delete(environmentId);
        if (renewed.renewed) {
          accessToken = renewed.accessToken;
          tokenType = renewed.tokenType;
          environment.accessToken = renewed.accessToken;
          environment.tokenType = renewed.tokenType;
          environment.tokenExpiresAt = renewed.tokenExpiresAt;
          environment.updatedAt = new Date().toISOString();
          logger.info("token.renewed", {
            environmentId,
            name,
            expiresAt: renewed.tokenExpiresAt,
          });
          try {
            await saveConfig(config, { configPath });
          } catch (error) {
            logger.warn("token.persist.failed", {
              environmentId,
              error: error.message,
            });
          }
        }
      } catch (error) {
        if (tokenIsExpired(environment.tokenExpiresAt)) throw error;
        renewalFailures.set(environmentId, {
          nextAttemptAt: Date.now() + 5 * 60_000,
          lastMessage: error.message,
        });
        logger.warn("token.renew.failed", {
          environmentId,
          name,
          retryIn: "5m",
          error: error.message,
        });
      }
    }

    const snapshot = await fetchShellSnapshot(baseUrl, accessToken, {
      tokenType,
      fetchImpl,
      signal,
    });

    if (signal?.aborted) return;

    const events = engine.processSnapshot(environment, snapshot);
    let sent = 0;
    let failed = 0;

    for (const event of events) {
      try {
        const result = await pushClient.send(event);
        sent += 1;
        logger.info("notification.sent", {
          environmentId,
          eventType: event.eventType,
          threadId: event.threadId,
          tag: event.tag,
          status: result.status,
        });
      } catch (error) {
        failed += 1;
        logger.error("notification.failed", {
          environmentId,
          eventType: event.eventType,
          threadId: event.threadId,
          status: error.status ?? null,
          error: error.message,
        });
      }
    }

    failures.delete(environmentId);
    logger.debug("poll.ok", {
      environmentId,
      name,
      threads: snapshot.threads.length,
      notifications: sent,
      failed,
    });

    await persistState(engine, statePath, logger);
  } catch (error) {
    if (signal?.aborted) return;

    const failure = failures.get(environmentId) ?? { count: 0, lastMessage: null };
    failure.count += 1;

    if (
      failure.count === 1 ||
      failure.lastMessage !== error.message ||
      failure.count % 30 === 0
    ) {
      logger.warn("poll.failed", {
        environmentId,
        name,
        attempt: failure.count,
        status: error.status ?? null,
        error: error.message,
      });
    }

    failure.lastMessage = error.message;
    failures.set(environmentId, failure);
  }
}

/**
 * Runs the polling loop. Resolves once `once` is true or the abort signal fires.
 */
export async function runWatcher({
  configPath,
  statePath,
  intervalMs = 2000,
  once = false,
  signal,
  logger = createLogger(),
  fetchImpl = globalThis.fetch,
} = {}) {
  const resolvedConfigPath = configPath ?? resolveConfigPath();
  const resolvedStatePath = statePath ?? resolveStatePath(resolvedConfigPath);

  const numericInterval = Number(intervalMs);
  if (!Number.isFinite(numericInterval) || numericInterval < 250) {
    throw new Error("--interval-ms must be at least 250");
  }

  let config = await loadConfig({ configPath: resolvedConfigPath });
  if (!config) {
    throw new Error(
      `No watcher config at ${resolvedConfigPath}. Run "configure-push" and "pair" first.`,
    );
  }
  if (!config.push?.url || !config.push?.adminToken) {
    throw new Error("Push server is not configured. Run `configure-push` first.");
  }

  const engine = new DiffEngine({
    state: await loadWatcherState(resolvedStatePath, logger),
    notifySubagents: config.notifySubagents,
  });

  const failures = new Map();
  const renewalFailures = new Map();
  const runtimeUrls = new Map();
  let pushClient = null;
  let pushKey = null;
  let stopping = false;

  const onAbort = () => {
    stopping = true;
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    while (!stopping && !signal?.aborted) {
      try {
        const reloaded = await loadConfig({
          configPath: resolvedConfigPath,
          allowMissing: false,
        });
        if (reloaded) config = reloaded;
      } catch (error) {
        logger.warn("config.reload.failed", { error: error.message });
      }

      if (!config.push?.url || !config.push?.adminToken) {
        logger.error("push.not_configured");
        break;
      }

      engine.setNotifySubagents(config.notifySubagents);

      const nextPushKey = `${config.push.url}\n${config.push.adminToken}`;
      if (pushClient === null || nextPushKey !== pushKey) {
        pushClient = new PushClient({
          url: config.push.url,
          adminToken: config.push.adminToken,
          fetchImpl,
        });
        pushKey = nextPushKey;
      }

      const enabledEnvironments = config.environments.filter(
        (environment) => environment.enabled !== false,
      );

      if (enabledEnvironments.length === 0) {
        logger.warn("environments.none_enabled");
      }

      for (const environment of enabledEnvironments) {
        if (stopping || signal?.aborted) break;
        await pollEnvironment({
          environment,
          config,
          configPath: resolvedConfigPath,
          engine,
          pushClient,
          statePath: resolvedStatePath,
          logger,
          signal,
          failures,
          renewalFailures,
          runtimeUrls,
          fetchImpl,
        });
      }

      await persistState(engine, resolvedStatePath, logger);

      if (once) break;

      try {
        await delay(numericInterval, { signal });
      } catch (error) {
        if (error?.name === "AbortError") {
          stopping = true;
          break;
        }
        throw error;
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await persistState(engine, resolvedStatePath, logger);
  }
}
