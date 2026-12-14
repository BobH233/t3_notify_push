const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { once } = require("node:events");

const { createApp } = require("../server");
const { JsonStore } = require("../lib/store");

const ADMIN_TOKEN = "test-admin-token";
const SUBSCRIPTION = {
  endpoint: "https://web.push.apple.com/test-subscription",
  keys: {
    p256dh: "test-p256dh-key",
    auth: "test-auth-key",
  },
};

async function startTestServer(t, { sendNotification, adminToken = ADMIN_TOKEN } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "t3-push-"));
  const store = new JsonStore(path.join(directory, "db.json"));
  await store.init();

  const app = createApp({
    store,
    publicKey: "test-public-key",
    adminToken,
    sendNotification:
      sendNotification ||
      (async () => {
        return { statusCode: 201 };
      }),
  });

  const server = http.createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  t.after(async () => {
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });

  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    store,
  };
}

async function addSubscription(baseUrl, subscription = SUBSCRIPTION) {
  const response = await fetch(`${baseUrl}/api/subscriptions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(subscription),
  });
  return { response, body: await response.json() };
}

function notify(baseUrl, body, token = ADMIN_TOKEN) {
  const headers = { "Content-Type": "application/json" };
  if (token) {
    headers["X-Admin-Token"] = token;
  }
  return fetch(`${baseUrl}/api/notify`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

test("GET /api/health reports ok and the subscription count", async (t) => {
  const { baseUrl } = await startTestServer(t);
  const response = await fetch(`${baseUrl}/api/health`);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, subscriptions: 0 });
});

test("GET /api/config exposes the VAPID public key", async (t) => {
  const { baseUrl } = await startTestServer(t);
  const response = await fetch(`${baseUrl}/api/config`);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    vapidPublicKey: "test-public-key",
    subscriptionCount: 0,
  });
});

test("subscriptions can be added, updated, and deleted", async (t) => {
  const { baseUrl } = await startTestServer(t);

  const created = await addSubscription(baseUrl);
  assert.equal(created.response.status, 201);
  assert.equal(created.body.ok, true);
  assert.equal(created.body.subscriptionCount, 1);

  const updated = await addSubscription(baseUrl, {
    ...SUBSCRIPTION,
    deviceLabel: "Bob's iPhone",
  });
  assert.equal(updated.response.status, 200);
  assert.equal(updated.body.subscriptionCount, 1);

  const health = await (await fetch(`${baseUrl}/api/health`)).json();
  assert.equal(health.subscriptions, 1);

  const config = await (await fetch(`${baseUrl}/api/config`)).json();
  assert.equal(config.subscriptionCount, 1);

  const removed = await fetch(`${baseUrl}/api/subscriptions`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ endpoint: SUBSCRIPTION.endpoint }),
  });
  const removedBody = await removed.json();

  assert.equal(removed.status, 200);
  assert.equal(removedBody.removed, true);
  assert.equal(removedBody.subscriptionCount, 0);

  const removedAgain = await fetch(`${baseUrl}/api/subscriptions`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ endpoint: SUBSCRIPTION.endpoint }),
  });
  assert.equal((await removedAgain.json()).removed, false);
});

test("invalid subscriptions are rejected", async (t) => {
  const { baseUrl } = await startTestServer(t);

  const missingKeys = await fetch(`${baseUrl}/api/subscriptions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ endpoint: SUBSCRIPTION.endpoint }),
  });
  assert.equal(missingKeys.status, 400);

  const insecureEndpoint = await addSubscription(baseUrl, {
    endpoint: "http://example.com/not-https",
    keys: SUBSCRIPTION.keys,
  });
  assert.equal(insecureEndpoint.response.status, 400);
});

test("POST /api/notify rejects invalid admin tokens", async (t) => {
  const { baseUrl, store } = await startTestServer(t);

  const missing = await notify(baseUrl, { title: "No token" }, "");
  assert.equal(missing.status, 401);

  const wrong = await notify(baseUrl, { title: "Wrong token" }, "nope");
  assert.equal(wrong.status, 401);
  assert.equal(store.snapshot().notifications.length, 0);
});

test("authorized notify builds exact deep links and sends the payload", async (t) => {
  const calls = [];
  const { baseUrl, store } = await startTestServer(t, {
    sendNotification: async (subscription, payload, options) => {
      calls.push({ subscription, payload: JSON.parse(payload), options });
      return { statusCode: 201 };
    },
  });

  await addSubscription(baseUrl);

  const response = await notify(baseUrl, {
    title: "Thread finished",
    body: "The build is ready.",
    eventType: "thread_finished",
    environmentId: "env-1",
    environmentLabel: "Mac mini",
    projectName: "inin_system",
    threadId: "thread-2",
    tag: "thread-finished",
    badgeCount: 3,
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(body, {
    ok: true,
    id: body.id,
    sent: 1,
    failed: 0,
    pruned: 0,
    deepLink: "t3code://threads/env-1/thread-2",
  });

  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].payload.deepLink,
    "t3code://threads/env-1/thread-2",
  );
  assert.equal(
    calls[0].payload.universalLink,
    "https://app.t3.codes/threads/env-1/thread-2",
  );
  assert.equal(calls[0].payload.title, "Thread finished");
  assert.equal(calls[0].payload.body, "The build is ready.");
  assert.equal(calls[0].payload.tag, "thread-finished");
  assert.equal(calls[0].payload.badgeCount, 3);
  assert.equal(calls[0].subscription.endpoint, SUBSCRIPTION.endpoint);

  const stored = store
    .snapshot()
    .notifications.find((notification) => notification.id === body.id);
  assert.equal(stored.title, "Thread finished");
  assert.equal(stored.body, "The build is ready.");
  assert.equal(stored.environmentId, "env-1");
  assert.equal(stored.environmentLabel, "Mac mini");
  assert.equal(stored.projectName, "inin_system");
  assert.equal(stored.threadId, "thread-2");
  assert.equal(stored.deepLink, "t3code://threads/env-1/thread-2");
  assert.equal(
    stored.universalLink,
    "https://app.t3.codes/threads/env-1/thread-2",
  );
  assert.equal(stored.clickedAt, null);

  const metadata = await fetch(`${baseUrl}/api/notifications/${body.id}`);
  assert.equal(metadata.status, 200);
  const metadataBody = await metadata.json();
  assert.equal(metadataBody.id, body.id);
  assert.equal(metadataBody.deepLink, "t3code://threads/env-1/thread-2");
  assert.equal(
    metadataBody.universalLink,
    "https://app.t3.codes/threads/env-1/thread-2",
  );
});

test("notify appends an encoded prompt and falls back to t3code://", async (t) => {
  const calls = [];
  const { baseUrl } = await startTestServer(t, {
    sendNotification: async (_subscription, payload) => {
      calls.push(JSON.parse(payload));
    },
  });

  await addSubscription(baseUrl);

  const prompted = await (
    await notify(baseUrl, {
      title: "Prompt ready",
      environmentId: "env 1",
      threadId: "thread/2",
      prompt: "Fix the failing test",
    })
  ).json();

  assert.equal(
    prompted.deepLink,
    "t3code://threads/env%201/thread%2F2?prompt=Fix%20the%20failing%20test",
  );
  assert.equal(
    calls[0].universalLink,
    "https://app.t3.codes/threads/env%201/thread%2F2",
  );

  const fallback = await (
    await notify(baseUrl, { title: "No thread", prompt: "hello" })
  ).json();

  assert.equal(fallback.deepLink, "t3code://?prompt=hello");
  assert.equal(calls[1].universalLink, null);
});

test("410 responses prune subscriptions while other devices still receive", async (t) => {
  const staleEndpoint = "https://web.push.apple.com/stale-subscription";
  const goodEndpoint = "https://web.push.apple.com/good-subscription";
  const { baseUrl, store } = await startTestServer(t, {
    sendNotification: async (subscription) => {
      if (subscription.endpoint === staleEndpoint) {
        const error = new Error("subscription expired");
        error.statusCode = 410;
        throw error;
      }
      return { statusCode: 201 };
    },
  });

  await addSubscription(baseUrl, {
    endpoint: staleEndpoint,
    keys: SUBSCRIPTION.keys,
  });
  await addSubscription(baseUrl, {
    endpoint: goodEndpoint,
    keys: SUBSCRIPTION.keys,
  });

  const response = await notify(baseUrl, { title: "Prune test" });
  const body = await response.json();
  const snapshot = store.snapshot();

  assert.equal(response.status, 200);
  assert.equal(body.sent, 1);
  assert.equal(body.failed, 0);
  assert.equal(body.pruned, 1);
  assert.equal(Object.keys(snapshot.subscriptions).length, 1);
  assert.ok(snapshot.subscriptions[goodEndpoint]);
  assert.equal(snapshot.subscriptions[staleEndpoint], undefined);
});

test("/open/:id records the click and redirects to the landing page", async (t) => {
  const { baseUrl, store } = await startTestServer(t);

  const created = await (
    await notify(baseUrl, {
      title: "Open me",
      environmentId: "env-1",
      threadId: "thread-2",
    })
  ).json();

  const opened = await fetch(`${baseUrl}/open/${created.id}`, {
    redirect: "manual",
  });

  assert.equal(opened.status, 302);
  assert.equal(
    opened.headers.get("location"),
    `/?open=${encodeURIComponent(created.id)}`,
  );

  const stored = store
    .snapshot()
    .notifications.find((notification) => notification.id === created.id);
  assert.ok(stored.clickedAt);

  const missing = await fetch(`${baseUrl}/open/does-not-exist`, {
    redirect: "manual",
  });
  assert.equal(missing.status, 302);
  assert.equal(missing.headers.get("location"), "/?open=does-not-exist");
});

test("GET /api/notifications/:id returns 404 for unknown ids", async (t) => {
  const { baseUrl } = await startTestServer(t);
  const response = await fetch(`${baseUrl}/api/notifications/unknown-id`);

  assert.equal(response.status, 404);
});

test("the PWA shell and service worker are served", async (t) => {
  const { baseUrl } = await startTestServer(t);

  const page = await fetch(`${baseUrl}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /text\/html/);
  assert.match(await page.text(), /T3 Push/);

  const manifest = await fetch(`${baseUrl}/manifest.webmanifest`);
  assert.equal(manifest.status, 200);
  assert.match(
    manifest.headers.get("content-type"),
    /application\/manifest\+json/,
  );

  const worker = await fetch(`${baseUrl}/sw.js`);
  assert.equal(worker.status, 200);
  assert.match(worker.headers.get("content-type"), /javascript/);
  assert.equal(worker.headers.get("service-worker-allowed"), "/");
});
