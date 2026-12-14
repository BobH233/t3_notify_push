import { backoffDelay, delay, normalizeBaseUrl, timeoutSignal, truncate } from "./util.mjs";

export const DEFAULT_PUSH_TIMEOUT_MS = 10_000;
export const DEFAULT_PUSH_RETRIES = 2;

export class PushClientError extends Error {
  constructor(message, { status = null, data = null, cause = undefined } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "PushClientError";
    this.status = status;
    this.data = data;
  }
}

function isRetryableStatus(status) {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function buildPayload(notification = {}) {
  return {
    title: String(notification.title ?? ""),
    body: String(notification.body ?? ""),
    eventType: String(notification.eventType ?? ""),
    environmentId: String(notification.environmentId ?? ""),
    environmentLabel: String(notification.environmentLabel ?? ""),
    projectName: String(notification.projectName ?? ""),
    threadId: String(notification.threadId ?? ""),
    tag: String(notification.tag ?? ""),
  };
}

export class PushClient {
  constructor({
    url,
    adminToken,
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_PUSH_TIMEOUT_MS,
    retries = DEFAULT_PUSH_RETRIES,
    retryDelayMs = 250,
    sleepImpl = delay,
  } = {}) {
    this.url = normalizeBaseUrl(url);
    this.adminToken = adminToken;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.retries = Number.isInteger(retries) && retries >= 0 ? retries : DEFAULT_PUSH_RETRIES;
    this.retryDelayMs = retryDelayMs;
    this.sleepImpl = sleepImpl;
  }

  #baseUrl() {
    return this.url.replace(/\/api\/notify\/?$/, "");
  }

  #notifyUrl() {
    return `${this.#baseUrl()}/api/notify`;
  }

  #healthUrl() {
    return `${this.#baseUrl()}/api/health`;
  }

  async send(notification) {
    if (typeof this.fetchImpl !== "function") {
      throw new PushClientError("No fetch implementation is available");
    }

    const payload = buildPayload(notification);
    const body = JSON.stringify(payload);
    const url = this.#notifyUrl();

    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      let error;

      try {
        const response = await this.fetchImpl(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Admin-Token": this.adminToken,
          },
          body,
          signal: timeoutSignal(this.timeoutMs),
        });

        let text = "";
        try {
          text = await response.text();
        } catch {
          text = "";
        }

        let data = null;
        if (text.trim()) {
          try {
            data = JSON.parse(text);
          } catch {
            data = null;
          }
        }

        if (response.ok) {
          return { ok: true, status: response.status, data };
        }

        const detail =
          (data && (data.error ?? data.message)) ??
          (text ? truncate(text, 160) : "");
        error = new PushClientError(
          `Push server responded ${response.status}${detail ? `: ${detail}` : ""}`,
          { status: response.status, data },
        );
      } catch (caught) {
        if (caught instanceof PushClientError) {
          error = caught;
        } else {
          error = new PushClientError(
            `Push request failed: ${caught?.message ?? caught}`,
            { cause: caught },
          );
        }
      }

      const retryable = error.status == null || isRetryableStatus(error.status);
      if (!retryable || attempt === this.retries) throw error;

      await this.sleepImpl(backoffDelay(this.retryDelayMs, attempt));
    }

    throw new PushClientError("Push request failed");
  }

  async checkHealth() {
    if (typeof this.fetchImpl !== "function") {
      throw new PushClientError("No fetch implementation is available");
    }

    const response = await this.fetchImpl(this.#healthUrl(), {
      method: "GET",
      headers: {
        Accept: "application/json",
        "X-Admin-Token": this.adminToken,
      },
      signal: timeoutSignal(this.timeoutMs),
    });

    let text = "";
    try {
      text = await response.text();
    } catch {
      text = "";
    }

    let data = null;
    if (text.trim()) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }

    return {
      ok: response.ok,
      status: response.status,
      data,
    };
  }
}

export async function sendNotification(clientOptions, notification) {
  const client =
    clientOptions instanceof PushClient ? clientOptions : new PushClient(clientOptions);
  return client.send(notification);
}

export function createPushClient(options) {
  return new PushClient(options);
}

export default PushClient;
