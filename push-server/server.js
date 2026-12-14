const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");

const webpush = require("web-push");

const { JsonStore } = require("./lib/store");

const PORT = Number(process.env.PORT || 3000);
const DATABASE_FILE =
  process.env.DB_FILE || path.join(__dirname, "data", "db.json");
const ADMIN_TOKEN = String(process.env.ADMIN_TOKEN || "").trim();
const VAPID_SUBJECT =
  process.env.VAPID_SUBJECT || "mailto:admin@example.com";
const PUBLIC_URL = String(process.env.PUBLIC_URL || "").trim();
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_BODY_BYTES = 64 * 1024;
const PUSH_TIMEOUT_MS = 10000;

const CONTENT_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

function now() {
  return new Date().toISOString();
}

function text(value, maxLength) {
  if (typeof value !== "string") {
    return "";
  }
  return value.trim().slice(0, maxLength);
}

function sendJson(response, statusCode, body, extraHeaders = {}) {
  const data = JSON.stringify(body);
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  response.end(data);
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  const digestA = crypto.createHash("sha256").update(a).digest();
  const digestB = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(digestA, digestB) && a.length === b.length;
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;

    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });

    request.on("end", () => {
      if (tooLarge) {
        reject(
          Object.assign(new Error("Request body is too large"), {
            statusCode: 413,
          }),
        );
        return;
      }

      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }

      try {
        const value = JSON.parse(raw);
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw new Error("not an object");
        }
        resolve(value);
      } catch {
        reject(
          Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }),
        );
      }
    });

    request.on("error", reject);
  });
}

function normalizeEndpoint(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw Object.assign(new Error("A subscription endpoint is required"), {
      statusCode: 400,
    });
  }

  let endpoint;
  try {
    endpoint = new URL(value.trim());
  } catch {
    throw Object.assign(new Error("The subscription endpoint is invalid"), {
      statusCode: 400,
    });
  }

  if (endpoint.protocol !== "https:") {
    throw Object.assign(
      new Error("The subscription endpoint must use HTTPS"),
      { statusCode: 400 },
    );
  }

  return endpoint.href;
}

function normalizeSubscription(value) {
  if (!value || typeof value !== "object") {
    throw Object.assign(new Error("Subscription data is required"), {
      statusCode: 400,
    });
  }

  const endpoint = normalizeEndpoint(value.endpoint);
  const p256dh = text(value.keys?.p256dh, 500);
  const auth = text(value.keys?.auth, 500);

  if (!p256dh || !auth) {
    throw Object.assign(new Error("Subscription keys are invalid"), {
      statusCode: 400,
    });
  }

  return {
    endpoint,
    keys: { p256dh, auth },
  };
}

function buildLinks({ environmentId, threadId, prompt }) {
  const environment = text(environmentId, 200);
  const thread = text(threadId, 200);
  const promptText = text(prompt, 500);

  let deepLink = "t3code://";
  if (environment && thread) {
    deepLink =
      `t3code://threads/${encodeURIComponent(environment)}` +
      `/${encodeURIComponent(thread)}`;
  }

  if (promptText) {
    deepLink += `?prompt=${encodeURIComponent(promptText)}`;
  }

  const universalLink =
    environment && thread
      ? `https://app.t3.codes/threads/${encodeURIComponent(environment)}` +
        `/${encodeURIComponent(thread)}`
      : null;

  return {
    environmentId: environment,
    threadId: thread,
    deepLink,
    universalLink,
  };
}

function publicNotification(notification) {
  return {
    id: notification.id,
    createdAt: notification.createdAt,
    eventType: notification.eventType,
    title: notification.title,
    body: notification.body,
    environmentId: notification.environmentId,
    environmentLabel: notification.environmentLabel,
    projectName: notification.projectName,
    threadId: notification.threadId,
    deepLink: notification.deepLink,
    universalLink: notification.universalLink,
    clickedAt: notification.clickedAt,
  };
}

function defaultSendNotification(subscription, payload, options) {
  return webpush.sendNotification(subscription, payload, options);
}

function applySecurityHeaders(response) {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "same-origin");
  response.setHeader(
    "Permissions-Policy",
    "notifications=(self), camera=(), microphone=(), geolocation=()",
  );
  response.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' data:; script-src 'self'; " +
      "style-src 'self'; connect-src 'self'; worker-src 'self'; " +
      "manifest-src 'self'; object-src 'none'; base-uri 'self'; " +
      "form-action 'self'",
  );
}

function isAdminRequest(request, adminToken) {
  const provided = request.headers["x-admin-token"];
  if (!adminToken || typeof provided !== "string" || !provided) {
    return false;
  }
  return safeEqual(provided, adminToken);
}

async function removeSubscriptions(store, endpoints) {
  if (endpoints.length === 0) {
    return;
  }

  await store.mutate((database) => {
    for (const endpoint of endpoints) {
      delete database.subscriptions[endpoint];
    }
  });
}

async function handleNotify(request, response, { store, adminToken, sendNotification }) {
  if (!isAdminRequest(request, adminToken)) {
    sendJson(response, 401, { error: "Invalid admin token" });
    return;
  }

  const body = await readJson(request);
  const id = crypto.randomUUID();
  const createdAt = now();
  const links = buildLinks(body);

  const title = text(body.title, 120) || "T3 Code";
  const bodyText = text(body.body, 600);
  const eventType = text(body.eventType, 40) || "notification";
  const environmentLabel = text(body.environmentLabel, 80);
  const projectName = text(body.projectName, 120);
  const tag = text(body.tag, 80) || `t3-${id}`;
  const badgeCount = Number.isInteger(body.badgeCount)
    ? Math.max(0, Math.min(99999, body.badgeCount))
    : null;

  const notification = {
    id,
    createdAt,
    eventType,
    title,
    body: bodyText,
    environmentId: links.environmentId,
    environmentLabel,
    projectName,
    threadId: links.threadId,
    deepLink: links.deepLink,
    universalLink: links.universalLink,
    clickedAt: null,
  };

  await store.mutate((database) => {
    database.notifications.push(notification);
  });

  const payload = {
    id,
    createdAt,
    title,
    body: bodyText,
    eventType,
    environmentId: links.environmentId,
    environmentLabel,
    projectName,
    threadId: links.threadId,
    deepLink: links.deepLink,
    universalLink: links.universalLink,
    tag,
    icon: "/icons/icon-192.png",
  };
  if (badgeCount !== null) {
    payload.badgeCount = badgeCount;
  }

  const subscriptions = Object.values(store.snapshot().subscriptions);
  const prunedEndpoints = [];
  let sent = 0;
  let failed = 0;

  const deliveries = await Promise.all(
    subscriptions.map(async (subscription) => {
      try {
        await sendNotification(
          {
            endpoint: subscription.endpoint,
            keys: subscription.keys,
          },
          JSON.stringify(payload),
          { TTL: 86400, urgency: "high", timeout: PUSH_TIMEOUT_MS },
        );
        return { status: "sent", endpoint: subscription.endpoint };
      } catch (error) {
        const statusCode = Number(error?.statusCode) || 0;
        return {
          status:
            statusCode === 404 || statusCode === 410 ? "pruned" : "failed",
          endpoint: subscription.endpoint,
          statusCode,
          error,
        };
      }
    }),
  );

  for (const delivery of deliveries) {
    if (delivery.status === "sent") {
      sent += 1;
    } else if (delivery.status === "pruned") {
      prunedEndpoints.push(delivery.endpoint);
    } else {
      failed += 1;
      console.error(
        `Push failed for ${delivery.endpoint}:`,
        delivery.error?.message || delivery.error,
      );
    }
  }

  await removeSubscriptions(store, prunedEndpoints);

  sendJson(response, 200, {
    ok: true,
    id,
    sent,
    failed,
    pruned: prunedEndpoints.length,
    deepLink: notification.deepLink,
  });
}

async function handleSubscriptionCreate(request, response, store) {
  const body = await readJson(request);
  const input =
    body.subscription && typeof body.subscription === "object"
      ? body.subscription
      : body;
  const subscription = normalizeSubscription(input);
  const deviceLabel = text(body.deviceLabel ?? input.deviceLabel, 80);
  const timestamp = now();

  const result = await store.mutate((database) => {
    const existing = database.subscriptions[subscription.endpoint];
    database.subscriptions[subscription.endpoint] = {
      endpoint: subscription.endpoint,
      keys: subscription.keys,
      deviceLabel,
      createdAt: existing?.createdAt || timestamp,
      updatedAt: timestamp,
    };
    return {
      updated: Boolean(existing),
      subscriptionCount: Object.keys(database.subscriptions).length,
    };
  });

  sendJson(response, result.updated ? 200 : 201, {
    ok: true,
    subscription: {
      endpoint: subscription.endpoint,
      deviceLabel,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    subscriptionCount: result.subscriptionCount,
  });
}

async function handleSubscriptionDelete(request, response, store) {
  const body = await readJson(request);
  const endpoint = normalizeEndpoint(body.endpoint);
  let removed = false;

  const subscriptionCount = await store.mutate((database) => {
    removed = Boolean(database.subscriptions[endpoint]);
    delete database.subscriptions[endpoint];
    return Object.keys(database.subscriptions).length;
  });

  sendJson(response, 200, { ok: true, removed, subscriptionCount });
}

async function handleOpen(request, response, store, rawId) {
  let id;
  try {
    id = decodeURIComponent(rawId);
  } catch {
    id = rawId;
  }

  const found = store
    .snapshot()
    .notifications.some((notification) => notification.id === id);

  if (found) {
    await store.mutate((database) => {
      const notification = database.notifications.find(
        (item) => item.id === id,
      );
      if (notification && !notification.clickedAt) {
        notification.clickedAt = now();
      }
    });
  }

  response.writeHead(302, {
    Location: `/?open=${encodeURIComponent(id)}`,
    "Cache-Control": "no-store",
    "Content-Length": 0,
  });
  response.end();
}

function contentHeaders(filePath, size, method) {
  const extension = path.extname(filePath).toLowerCase();
  const fileName = path.basename(filePath);
  const headers = {
    "Content-Type":
      CONTENT_TYPES[extension] || "application/octet-stream",
    "Content-Length": size,
  };

  if (
    extension === ".html" ||
    extension === ".js" ||
    extension === ".css" ||
    fileName === "sw.js" ||
    extension === ".webmanifest"
  ) {
    headers["Cache-Control"] = "no-cache";
  } else {
    headers["Cache-Control"] = "public, max-age=86400";
  }

  if (fileName === "sw.js") {
    headers["Service-Worker-Allowed"] = "/";
  }

  if (method === "HEAD") {
    headers["Content-Length"] = size;
  }

  return headers;
}

async function serveStatic(request, response, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    sendJson(response, 400, { error: "Invalid path" });
    return;
  }

  if (decoded.includes("\0")) {
    sendJson(response, 400, { error: "Invalid path" });
    return;
  }

  const relative = decoded === "/" ? "/index.html" : decoded;
  const filePath = path.resolve(PUBLIC_DIR, `.${relative}`);
  const root = `${PUBLIC_DIR}${path.sep}`;

  if (!filePath.startsWith(root)) {
    sendJson(response, 404, { error: "Not found" });
    return;
  }

  let stats;
  try {
    stats = await fsp.stat(filePath);
  } catch {
    sendJson(response, 404, { error: "Not found" });
    return;
  }

  if (!stats.isFile()) {
    sendJson(response, 404, { error: "Not found" });
    return;
  }

  response.writeHead(
    200,
    contentHeaders(filePath, stats.size, request.method),
  );

  if (request.method === "HEAD") {
    response.end();
    return;
  }

  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on("error", reject);
    stream.on("end", resolve);
    stream.pipe(response);
  });
}

function createApp({
  store,
  publicKey,
  adminToken = "",
  sendNotification = defaultSendNotification,
}) {
  if (!store) {
    throw new Error("A store is required");
  }

  return function handler(request, response) {
    applySecurityHeaders(response);

    if (request.url?.startsWith("/api/")) {
      response.setHeader("Cache-Control", "no-store");
    }

    handleRequest(request, response, {
      store,
      publicKey,
      adminToken,
      sendNotification,
    }).catch((error) => {
      const statusCode = Number(error?.statusCode) || 500;
      if (statusCode >= 500) {
        console.error(error);
      }

      if (response.headersSent) {
        response.destroy();
        return;
      }

      sendJson(response, statusCode, {
        error:
          statusCode >= 500
            ? "Internal server error"
            : error?.message || "Request failed",
      });
    });
  };
}

async function handleRequest(request, response, context) {
  const { store, publicKey } = context;
  const method = request.method || "GET";
  const url = new URL(request.url || "/", "http://localhost");
  const pathname = url.pathname;

  if (pathname === "/api/health") {
    if (method !== "GET") {
      return methodNotAllowed(response, ["GET"]);
    }
    sendJson(response, 200, {
      ok: true,
      subscriptions: Object.keys(store.snapshot().subscriptions).length,
    });
    return;
  }

  if (pathname === "/api/config") {
    if (method !== "GET") {
      return methodNotAllowed(response, ["GET"]);
    }
    sendJson(response, 200, {
      vapidPublicKey: publicKey,
      subscriptionCount: Object.keys(store.snapshot().subscriptions).length,
    });
    return;
  }

  if (pathname === "/api/subscriptions") {
    if (method === "POST") {
      await handleSubscriptionCreate(request, response, store);
      return;
    }
    if (method === "DELETE") {
      await handleSubscriptionDelete(request, response, store);
      return;
    }
    return methodNotAllowed(response, ["POST", "DELETE"]);
  }

  if (pathname === "/api/notify") {
    if (method !== "POST") {
      return methodNotAllowed(response, ["POST"]);
    }
    await handleNotify(request, response, context);
    return;
  }

  const notificationMatch = pathname.match(/^\/api\/notifications\/([^/]+)$/);
  if (notificationMatch) {
    if (method !== "GET") {
      return methodNotAllowed(response, ["GET"]);
    }

    let id;
    try {
      id = decodeURIComponent(notificationMatch[1]);
    } catch {
      sendJson(response, 400, { error: "Invalid notification id" });
      return;
    }

    const notification = store
      .snapshot()
      .notifications.find((item) => item.id === id);

    if (!notification) {
      sendJson(response, 404, { error: "Notification not found" });
      return;
    }

    sendJson(response, 200, publicNotification(notification));
    return;
  }

  const openMatch = pathname.match(/^\/open\/([^/]+)$/);
  if (openMatch) {
    if (method !== "GET" && method !== "HEAD") {
      return methodNotAllowed(response, ["GET", "HEAD"]);
    }
    await handleOpen(request, response, store, openMatch[1]);
    return;
  }

  if (method === "GET" || method === "HEAD") {
    await serveStatic(request, response, pathname);
    return;
  }

  methodNotAllowed(response, ["GET", "HEAD"]);
}

function methodNotAllowed(response, methods) {
  sendJson(
    response,
    405,
    { error: "Method not allowed" },
    { Allow: methods.join(", ") },
  );
}

async function configureVapid(store) {
  let publicKey = text(process.env.VAPID_PUBLIC_KEY, 500);
  let privateKey = text(process.env.VAPID_PRIVATE_KEY, 500);

  if (Boolean(publicKey) !== Boolean(privateKey)) {
    throw new Error(
      "VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be set together",
    );
  }

  if (!publicKey) {
    const snapshot = store.snapshot();
    if (snapshot.vapid?.publicKey && snapshot.vapid?.privateKey) {
      publicKey = snapshot.vapid.publicKey;
      privateKey = snapshot.vapid.privateKey;
    } else {
      const keys = webpush.generateVAPIDKeys();
      publicKey = keys.publicKey;
      privateKey = keys.privateKey;
      await store.mutate((database) => {
        database.vapid = keys;
      });
      console.log("Generated a new VAPID key pair and saved it to the database");
    }
  }

  webpush.setVapidDetails(VAPID_SUBJECT, publicKey, privateKey);
  return publicKey;
}

async function start() {
  if (!ADMIN_TOKEN) {
    throw new Error(
      "ADMIN_TOKEN is required. Set it to a long random value before starting the server.",
    );
  }

  const store = new JsonStore(DATABASE_FILE);
  await store.init();
  const publicKey = await configureVapid(store);
  const server = http.createServer(
    createApp({ store, publicKey, adminToken: ADMIN_TOKEN }),
  );

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`T3 Push listening on http://0.0.0.0:${PORT}`);
    console.log(`Database: ${DATABASE_FILE}`);
    if (PUBLIC_URL) {
      console.log(`Public URL: ${PUBLIC_URL}`);
    }
    console.log(
      `VAPID public key: ${publicKey.slice(0, 16)}...${publicKey.slice(-8)}`,
    );
  });

  const shutdown = (signal) => {
    console.log(`${signal} received, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

if (require.main === module) {
  start().catch((error) => {
    console.error(error.message || error);
    process.exit(1);
  });
}

module.exports = {
  buildLinks,
  createApp,
  normalizeSubscription,
  start,
};
