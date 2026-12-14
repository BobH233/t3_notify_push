import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { createEmptyState } from "./diffEngine.mjs";
import {
  expandHome,
  isPlainObject,
  normalizeBaseUrl,
  readJsonFile,
  writeJsonFileAtomic,
} from "./util.mjs";

export const CONFIG_VERSION = 1;
export const DEFAULT_CONFIG_DIR = join(homedir(), ".config", "t3-web-push");
export const DEFAULT_SCOPE = "orchestration:read";

function asString(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function resolveConfigPath(env = process.env) {
  const custom = asString(env.T3_WEB_PUSH_CONFIG);
  return custom ? expandHome(custom) : join(DEFAULT_CONFIG_DIR, "config.json");
}

export function resolveStatePath(configPath = resolveConfigPath(), env = process.env) {
  const custom = asString(env.T3_WEB_PUSH_STATE);
  if (custom) return expandHome(custom);
  return join(dirname(configPath), "state.json");
}

export function createEmptyConfig() {
  return {
    version: CONFIG_VERSION,
    push: null,
    notifySubagents: false,
    environments: [],
  };
}

export function normalizeEnvironment(raw) {
  if (!isPlainObject(raw)) return null;

  const environmentId = asString(raw.environmentId);
  if (!environmentId) return null;

  const name = asString(raw.name) || asString(raw.environmentLabel) || environmentId;
  const environmentLabel = asString(raw.environmentLabel) || name;

  const url = asString(raw.url);
  const runtimeFile = asString(raw.runtimeFile);

  return {
    name,
    environmentId,
    environmentLabel,
    ...(url ? { url } : {}),
    ...(runtimeFile ? { runtimeFile } : {}),
    accessToken: asString(raw.accessToken),
    tokenType: asString(raw.tokenType) || "Bearer",
    tokenExpiresAt: asString(raw.tokenExpiresAt) || null,
    scope: asString(raw.scope) || DEFAULT_SCOPE,
    enabled: raw.enabled !== false,
    createdAt: asString(raw.createdAt) || null,
    updatedAt: asString(raw.updatedAt) || null,
    lastPairedAt: asString(raw.lastPairedAt) || null,
  };
}

export function normalizeConfig(raw) {
  const config = createEmptyConfig();
  if (!isPlainObject(raw)) return config;

  if (isPlainObject(raw.push)) {
    const url = asString(raw.push.url);
    const adminToken = asString(raw.push.adminToken);
    if (url && adminToken) {
      config.push = {
        url,
        adminToken,
        updatedAt: asString(raw.push.updatedAt) || null,
      };
    }
  }

  config.notifySubagents = raw.notifySubagents === true;
  config.environments = Array.isArray(raw.environments)
    ? raw.environments.map(normalizeEnvironment).filter(Boolean)
    : [];

  return config;
}

export async function loadConfig({ configPath = resolveConfigPath(), allowMissing = true } = {}) {
  const raw = await readJsonFile(configPath, { allowMissing });
  if (raw === null) return null;
  if (!isPlainObject(raw)) throw new Error(`Invalid config in ${configPath}`);
  return normalizeConfig(raw);
}

export async function saveConfig(config, { configPath = resolveConfigPath() } = {}) {
  const normalized = normalizeConfig(config);
  await writeJsonFileAtomic(configPath, normalized, { mode: 0o600 });
  return normalized;
}

export function upsertEnvironment(config, environment) {
  const normalized = normalizeEnvironment(environment);
  if (!normalized) throw new Error("An environmentId is required");

  const index = config.environments.findIndex(
    (entry) => entry.environmentId === normalized.environmentId,
  );

  if (index === -1) {
    config.environments.push(normalized);
  } else {
    config.environments[index] = {
      ...config.environments[index],
      ...normalized,
      createdAt: config.environments[index].createdAt ?? normalized.createdAt,
    };
  }

  return config;
}

export function setPushConfig(config, { url, adminToken }) {
  const parsed = normalizeBaseUrl(url);
  if (!asString(adminToken)) throw new Error("An admin token is required");

  config.push = {
    url: parsed,
    adminToken: asString(adminToken),
    updatedAt: new Date().toISOString(),
  };
  return config;
}

export async function loadState({ statePath = resolveStatePath() } = {}) {
  const raw = await readJsonFile(statePath, { allowMissing: true });
  if (raw === null) return createEmptyState();
  if (!isPlainObject(raw) || raw.version !== 1 || !isPlainObject(raw.environments)) {
    throw new Error(`Invalid watcher state in ${statePath}`);
  }
  return raw;
}

export async function saveState(state, { statePath = resolveStatePath() } = {}) {
  await writeJsonFileAtomic(statePath, state, { mode: 0o600 });
}
