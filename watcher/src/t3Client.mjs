import { readFileSync } from "node:fs";

import {
  expandHome,
  isPlainObject,
  normalizeBaseUrl,
  readResponseBody,
  stripBom,
  timeoutSignal,
  truncate,
} from "./util.mjs";

export const TOKEN_EXCHANGE_GRANT =
  "urn:ietf:params:oauth:grant-type:token-exchange";
export const BOOTSTRAP_TOKEN_TYPE =
  "urn:t3:params:oauth:token-type:environment-bootstrap";
export const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";
export const DEFAULT_SCOPE = "orchestration:read";
export const DEFAULT_CLIENT_LABEL = "t3-web-push-watcher";
export const TOKEN_REFRESH_SKEW_MS = 10 * 60 * 1000;
export const DEFAULT_TIMEOUT_MS = 15_000;

export class T3ClientError extends Error {
  constructor(message, { status = null, code = null, cause = undefined } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "T3ClientError";
    this.status = status;
    this.code = code;
  }
}

function normalizeOptions(options) {
  if (typeof options === "function") return { fetchImpl: options };
  return isPlainObject(options) ? options : {};
}

async function requestJson(url, options = {}) {
  const {
    method = "GET",
    headers = {},
    body = undefined,
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
  } = options;

  if (typeof fetchImpl !== "function") {
    throw new T3ClientError("No fetch implementation is available");
  }

  let response;
  try {
    response = await fetchImpl(url, {
      method,
      headers,
      body,
      signal: timeoutSignal(timeoutMs, signal),
    });
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new T3ClientError("T3 environment request timed out", { cause: error });
    }
    throw new T3ClientError(`T3 environment request failed: ${error?.message ?? error}`, {
      cause: error,
    });
  }

  let text = "";
  let data = null;
  try {
    ({ text, data } = await readResponseBody(response));
  } catch (error) {
    throw new T3ClientError("Could not read the T3 environment response", { cause: error });
  }

  if (!response.ok) {
    const code =
      (isPlainObject(data) && (data.error ?? data.code)) ||
      (typeof data?.error === "string" ? data.error : null);
    const description =
      (isPlainObject(data) &&
        (data.error_description ?? data.message ?? data.reason)) ||
      null;
    const suffix = `${code ? ` (${code})` : ""}${
      description ? `: ${truncate(description, 200)}` : ""
    }`;
    throw new T3ClientError(
      `T3 environment responded ${response.status}${suffix}`,
      { status: response.status, code: code ? String(code) : null },
    );
  }

  return data;
}

function normalizeTokenResponse(data, fallbackScope) {
  if (!isPlainObject(data) || typeof data.access_token !== "string" || !data.access_token) {
    throw new T3ClientError("T3 environment returned an invalid token response");
  }

  const expiresIn = Number(data.expires_in);

  return {
    access_token: data.access_token,
    token_type: typeof data.token_type === "string" ? data.token_type : "Bearer",
    expires_in: Number.isFinite(expiresIn) ? expiresIn : null,
    scope: typeof data.scope === "string" ? data.scope : fallbackScope,
  };
}

function tokenRequestBody({
  subjectToken,
  subjectTokenType,
  scope,
  includeScope = true,
  clientLabel = DEFAULT_CLIENT_LABEL,
}) {
  const body = new URLSearchParams({
    grant_type: TOKEN_EXCHANGE_GRANT,
    subject_token: subjectToken,
    subject_token_type: subjectTokenType,
    requested_token_type: ACCESS_TOKEN_TYPE,
    client_label: clientLabel,
  });

  if (includeScope && scope) body.set("scope", scope);
  return body.toString();
}

export async function exchangePairingToken(baseUrl, pairingToken, options = {}) {
  const opts = normalizeOptions(options);
  const token = typeof pairingToken === "string" ? pairingToken.trim() : "";
  if (!token) throw new T3ClientError("A pairing token is required");

  const base = normalizeBaseUrl(baseUrl);
  const data = await requestJson(`${base}/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: tokenRequestBody({
      subjectToken: token,
      subjectTokenType: BOOTSTRAP_TOKEN_TYPE,
      scope: opts.scope ?? DEFAULT_SCOPE,
      clientLabel: opts.clientLabel,
    }),
    fetchImpl: opts.fetchImpl ?? globalThis.fetch,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    signal: opts.signal,
  });

  return normalizeTokenResponse(data, opts.scope ?? DEFAULT_SCOPE);
}

export async function renewAccessToken(baseUrl, accessToken, options = {}) {
  const opts = normalizeOptions(options);
  const token = typeof accessToken === "string" ? accessToken.trim() : "";
  if (!token) throw new T3ClientError("An access token is required");

  const base = normalizeBaseUrl(baseUrl);
  const data = await requestJson(`${base}/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: tokenRequestBody({
      subjectToken: token,
      subjectTokenType: ACCESS_TOKEN_TYPE,
      // T3 requires an omitted scope when renewing an access token.
      includeScope: opts.scope !== undefined,
      scope: opts.scope,
      clientLabel: opts.clientLabel,
    }),
    fetchImpl: opts.fetchImpl ?? globalThis.fetch,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    signal: opts.signal,
  });

  return normalizeTokenResponse(data, opts.scope ?? DEFAULT_SCOPE);
}

export function tokenExpiresAtFromNow(expiresInSeconds, nowMs = Date.now()) {
  const seconds = expiresInSeconds == null ? Number.NaN : Number(expiresInSeconds);
  const durationMs =
    Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 60 * 60 * 1000;
  return new Date(nowMs + durationMs).toISOString();
}

export function tokenExpiryMs(tokenExpiresAt) {
  if (typeof tokenExpiresAt === "number" && Number.isFinite(tokenExpiresAt)) {
    return tokenExpiresAt < 1e12 ? tokenExpiresAt * 1000 : tokenExpiresAt;
  }
  if (typeof tokenExpiresAt !== "string" || !tokenExpiresAt.trim()) return null;

  const trimmed = tokenExpiresAt.trim();
  if (/^\d+$/.test(trimmed)) {
    const numeric = Number(trimmed);
    return numeric < 1e12 ? numeric * 1000 : numeric;
  }

  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function shouldRenewToken(
  tokenExpiresAt,
  nowMs = Date.now(),
  skewMs = TOKEN_REFRESH_SKEW_MS,
) {
  const expiry = tokenExpiryMs(tokenExpiresAt);
  if (expiry === null) return true;
  return expiry - nowMs <= skewMs;
}

export function tokenIsExpired(tokenExpiresAt, nowMs = Date.now()) {
  const expiry = tokenExpiryMs(tokenExpiresAt);
  return expiry !== null && expiry <= nowMs;
}

export async function ensureFreshToken(baseUrl, environment, options = {}) {
  const opts = normalizeOptions(options);
  const nowMs =
    typeof opts.now === "number"
      ? opts.now
      : typeof opts.now === "function"
        ? Number(opts.now())
        : Date.now();

  if (
    environment?.accessToken &&
    !shouldRenewToken(environment.tokenExpiresAt, nowMs, opts.skewMs)
  ) {
    return {
      accessToken: environment.accessToken,
      tokenType: environment.tokenType || "Bearer",
      tokenExpiresAt: environment.tokenExpiresAt,
      renewed: false,
      expiresIn: null,
    };
  }

  const token = await renewAccessToken(baseUrl, environment?.accessToken, opts);
  return {
    accessToken: token.access_token,
    tokenType: token.token_type || "Bearer",
    tokenExpiresAt: tokenExpiresAtFromNow(token.expires_in, nowMs),
    renewed: true,
    expiresIn: token.expires_in,
  };
}

export function runtimeDescriptorBaseUrl(descriptor) {
  if (!isPlainObject(descriptor)) {
    throw new T3ClientError("The runtime file does not contain a JSON object");
  }

  const nested =
    isPlainObject(descriptor.runtime) && descriptor.runtime
      ? descriptor.runtime
      : isPlainObject(descriptor.server) && descriptor.server
        ? descriptor.server
        : null;

  for (const candidate of [descriptor, nested]) {
    if (!candidate) continue;

    if (typeof candidate.baseUrl === "string" && candidate.baseUrl.trim()) {
      return normalizeBaseUrl(candidate.baseUrl);
    }
    if (typeof candidate.url === "string" && candidate.url.trim()) {
      return normalizeBaseUrl(candidate.url);
    }

    const port = Number(candidate.port);
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      let host = typeof candidate.host === "string" ? candidate.host.trim() : "";
      if (!host || host === "0.0.0.0" || host === "::" || host === "[::]") {
        host = "127.0.0.1";
      }
      if (host.includes(":") && !host.startsWith("[")) host = `[${host}]`;
      return normalizeBaseUrl(`http://${host}:${port}`);
    }
  }

  if (typeof descriptor.origin === "string" && descriptor.origin.trim()) {
    return normalizeBaseUrl(descriptor.origin);
  }

  throw new T3ClientError(
    "The runtime file does not expose a usable port, url, or baseUrl",
  );
}

export function readRuntimeFileBaseUrl(runtimeFile, { readFile = readFileSync } = {}) {
  if (typeof runtimeFile !== "string" || !runtimeFile.trim()) {
    throw new T3ClientError("A runtime file path is required");
  }

  const filePath = expandHome(runtimeFile.trim());
  let text;
  try {
    text = readFile(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new T3ClientError(`Runtime file not found: ${filePath}`, { cause: error });
    }
    throw new T3ClientError(`Could not read the runtime file: ${filePath}`, { cause: error });
  }

  let descriptor;
  try {
    descriptor = JSON.parse(stripBom(String(text)));
  } catch {
    throw new T3ClientError(`The runtime file is not valid JSON: ${filePath}`);
  }

  return runtimeDescriptorBaseUrl(descriptor);
}

export function resolveEnvironmentBaseUrl(environment, options = {}) {
  if (!isPlainObject(environment)) {
    throw new T3ClientError("An environment configuration is required");
  }

  if (typeof environment.runtimeFile === "string" && environment.runtimeFile.trim()) {
    return readRuntimeFileBaseUrl(environment.runtimeFile, options);
  }

  if (typeof environment.url === "string" && environment.url.trim()) {
    return normalizeBaseUrl(environment.url);
  }

  throw new T3ClientError(
    `Environment ${environment.environmentId ?? environment.name ?? ""} has no url or runtimeFile`,
  );
}

export const resolveBaseUrl = resolveEnvironmentBaseUrl;

export async function fetchEnvironmentDescriptor(baseUrl, options = {}) {
  const opts = normalizeOptions(options);
  const base = normalizeBaseUrl(baseUrl);
  const data = await requestJson(`${base}/.well-known/t3/environment`, {
    method: "GET",
    headers: { Accept: "application/json" },
    fetchImpl: opts.fetchImpl ?? globalThis.fetch,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    signal: opts.signal,
  });

  if (!isPlainObject(data) || typeof data.environmentId !== "string" || !data.environmentId) {
    throw new T3ClientError("The T3 environment descriptor is missing an environmentId");
  }

  return {
    ...data,
    environmentId: data.environmentId,
    label:
      typeof data.label === "string" && data.label
        ? data.label
        : data.environmentId,
  };
}

function extractShellSnapshot(payload) {
  if (!isPlainObject(payload)) {
    throw new T3ClientError("The T3 shell response is not a JSON object");
  }

  const candidate =
    isPlainObject(payload.snapshot) && payload.snapshot
      ? payload.snapshot
      : isPlainObject(payload.data) && payload.data
        ? payload.data
        : payload;

  const projects = Array.isArray(candidate.projects)
    ? candidate.projects
    : Array.isArray(payload.projects)
      ? payload.projects
      : null;
  const threads = Array.isArray(candidate.threads)
    ? candidate.threads
    : Array.isArray(payload.threads)
      ? payload.threads
      : null;

  if (projects === null && threads === null) {
    // Compact shell JSON omits empty arrays and defaults. If the server marks
    // the payload as compact, an omitted array simply means it is empty.
    if (candidate.compactShell === true || payload.compactShell === true) {
      return { projects: [], threads: [] };
    }
    throw new T3ClientError("The T3 shell response has no projects or threads arrays");
  }

  return {
    projects: projects ?? [],
    threads: threads ?? [],
  };
}

export async function fetchShellSnapshot(baseUrl, accessToken, options = {}) {
  const opts = normalizeOptions(options);
  const token = typeof accessToken === "string" ? accessToken.trim() : "";
  if (!token) throw new T3ClientError("An access token is required");

  const base = normalizeBaseUrl(baseUrl);
  const tokenType = opts.tokenType || "Bearer";
  const data = await requestJson(`${base}/api/orchestration/shell`, {
    method: "GET",
    headers: {
      Authorization: `${tokenType} ${token}`,
      Accept: "application/json",
      "x-t3-orchestration-protocol": "2",
    },
    fetchImpl: opts.fetchImpl ?? globalThis.fetch,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    signal: opts.signal,
  });

  return extractShellSnapshot(data);
}

export { extractShellSnapshot };
