import assert from "node:assert/strict";
import test from "node:test";

import { PushClient, PushClientError, createPushClient } from "../src/pushClient.mjs";

function jsonResponse(body, { status = 200 } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const NOTIFICATION = {
  title: "✅ 任务完成 · Fix login",
  body: "All tests pass.",
  eventType: "complete",
  environmentId: "env-123",
  environmentLabel: "Mac T3",
  projectName: "Web App",
  threadId: "thread-1",
  tag: "t3w:env-123:thread-1:complete",
};

test("send posts the notification with admin headers and exact payload", async () => {
  let captured;
  const client = new PushClient({
    url: "https://push.example.com/",
    adminToken: "admin-secret",
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return jsonResponse({ ok: true });
    },
  });

  const result = await client.send(NOTIFICATION);

  assert.equal(captured.url, "https://push.example.com/api/notify");
  assert.equal(captured.init.method, "POST");
  assert.equal(captured.init.headers["Content-Type"], "application/json");
  assert.equal(captured.init.headers["X-Admin-Token"], "admin-secret");
  assert.deepEqual(JSON.parse(captured.init.body), NOTIFICATION);
  assert.deepEqual(result, { ok: true, status: 200, data: { ok: true } });
});

test("a url that already ends in /api/notify is not doubled", async () => {
  let calledUrl;
  const client = new PushClient({
    url: "https://push.example.com/api/notify",
    adminToken: "admin",
    fetchImpl: async (url) => {
      calledUrl = url;
      return jsonResponse({ ok: true });
    },
  });

  await client.send(NOTIFICATION);
  assert.equal(calledUrl, "https://push.example.com/api/notify");
});

test("transient failures are retried with backoff", async () => {
  let attempts = 0;
  const delays = [];
  const client = new PushClient({
    url: "https://push.example.com",
    adminToken: "admin",
    retryDelayMs: 10,
    sleepImpl: async (ms) => {
      delays.push(ms);
    },
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) throw new TypeError("fetch failed");
      if (attempts === 2) return jsonResponse({ error: "busy" }, { status: 503 });
      return jsonResponse({ ok: true });
    },
  });

  const result = await client.send(NOTIFICATION);

  assert.equal(attempts, 3);
  assert.equal(result.status, 200);
  assert.deepEqual(delays, [10, 20]);
});

test("transient failures that exhaust retries throw", async () => {
  let attempts = 0;
  const client = new PushClient({
    url: "https://push.example.com",
    adminToken: "admin",
    retryDelayMs: 0,
    sleepImpl: async () => {},
    fetchImpl: async () => {
      attempts += 1;
      throw new TypeError("network down");
    },
  });

  await assert.rejects(client.send(NOTIFICATION), PushClientError);
  assert.equal(attempts, 3);
});

test("non-retryable 4xx responses fail immediately", async () => {
  let attempts = 0;
  const client = new PushClient({
    url: "https://push.example.com",
    adminToken: "bad-admin",
    retryDelayMs: 0,
    sleepImpl: async () => {},
    fetchImpl: async () => {
      attempts += 1;
      return jsonResponse({ error: "unauthorized" }, { status: 401 });
    },
  });

  await assert.rejects(client.send(NOTIFICATION), (error) => {
    assert.ok(error instanceof PushClientError);
    assert.equal(error.status, 401);
    return true;
  });
  assert.equal(attempts, 1);
});

test("checkHealth calls /api/health and reports the status", async () => {
  let captured;
  const client = new PushClient({
    url: "https://push.example.com/",
    adminToken: "admin",
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return jsonResponse({ ok: true, uptime: 42 });
    },
  });

  const health = await client.checkHealth();

  assert.equal(captured.url, "https://push.example.com/api/health");
  assert.equal(captured.init.method, "GET");
  assert.equal(captured.init.headers["X-Admin-Token"], "admin");
  assert.deepEqual(health, {
    ok: true,
    status: 200,
    data: { ok: true, uptime: 42 },
  });
});

test("missing optional notification fields serialize as empty strings", async () => {
  let captured;
  const client = createPushClient({
    url: "https://push.example.com",
    adminToken: "admin",
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return jsonResponse({ ok: true });
    },
  });

  await client.send({ title: "T", body: "B", eventType: "input" });

  assert.deepEqual(JSON.parse(captured.init.body), {
    title: "T",
    body: "B",
    eventType: "input",
    environmentId: "",
    environmentLabel: "",
    projectName: "",
    threadId: "",
    tag: "",
  });
});
