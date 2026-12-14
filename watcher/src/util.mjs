import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function expandHome(value) {
  if (typeof value !== "string" || value.length === 0) return value;
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

export function normalizeBaseUrl(value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("A base URL is required");
  }

  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new Error("Invalid URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("URL must use http:// or https://");
  }

  parsed.hash = "";
  parsed.search = "";
  return parsed.toString().replace(/\/+$/, "");
}

export function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export async function readJsonFile(filePath, { allowMissing = true } = {}) {
  let text;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if (allowMissing && error?.code === "ENOENT") return null;
    throw error;
  }

  try {
    return JSON.parse(stripBom(text));
  } catch {
    throw new Error(`Invalid JSON in ${filePath}`);
  }
}

export async function writeJsonFileAtomic(filePath, value, { mode = 0o600 } = {}) {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });

  const tempPath = join(
    dir,
    `.${basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const content = `${JSON.stringify(value, null, 2)}\n`;

  let handle;
  try {
    handle = await open(tempPath, "wx", mode);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;

    await rename(tempPath, filePath);
    await chmod(filePath, mode).catch(() => {});

    // Best effort directory fsync so the rename is durable across a hard crash.
    try {
      const dirHandle = await open(dir, "r");
      await dirHandle.sync();
      await dirHandle.close();
    } catch {
      // Some filesystems do not allow syncing a directory handle.
    }
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

export function truncate(value, maxLength) {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

export function sanitizeTag(value, maxLength = 180) {
  const tag = String(value ?? "")
    .replace(/[^a-zA-Z0-9._:-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return tag.slice(0, maxLength) || "t3-web-push";
}

export function abortedError(message = "Operation aborted") {
  const error = new Error(message);
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  return error;
}

export function delay(ms, { signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortedError());
      return;
    }

    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, Math.max(0, ms));

    function cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }

    function onAbort() {
      cleanup();
      reject(abortedError());
    }

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function timeoutSignal(timeoutMs, signal) {
  const signals = [];
  if (signal) signals.push(signal);
  if (Number.isFinite(timeoutMs) && timeoutMs > 0 && typeof AbortSignal.timeout === "function") {
    signals.push(AbortSignal.timeout(timeoutMs));
  }

  if (signals.length === 0) return undefined;
  if (signals.length === 1) return signals[0];
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);
  return signals[0];
}

export function backoffDelay(baseMs, attempt) {
  return Math.max(0, baseMs) * 2 ** Math.max(0, attempt);
}

/**
 * Reads a fetch response as text/JSON while tolerating simple test doubles that
 * only implement `json()`.
 */
export async function readResponseBody(response) {
  let text = "";
  let data = null;

  if (typeof response?.text === "function") {
    try {
      text = await response.text();
    } catch {
      text = "";
    }
  }

  if (text && text.trim()) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  } else if (typeof response?.json === "function") {
    try {
      data = await response.json();
    } catch {
      data = null;
    }
  }

  return { text, data };
}
