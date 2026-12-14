const DEFAULT_TITLE = "T3 Push";
const DEFAULT_ICON = "/icons/icon-192.png";
const RECENT_CACHE = "t3-push-recent-v1";
const MAX_RECENT = 20;

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function cacheKey(id) {
  return new URL(
    `/__t3_push_notifications__/${encodeURIComponent(id)}`,
    self.location.origin,
  ).href;
}

function jsonResponse(value) {
  return new Response(JSON.stringify(value), {
    headers: { "Content-Type": "application/json" },
  });
}

async function cacheNotification(record) {
  if (!("caches" in self)) {
    return;
  }

  try {
    const cache = await caches.open(RECENT_CACHE);
    await cache.put(cacheKey(record.id), jsonResponse(record));

    const requests = await cache.keys();
    if (requests.length <= MAX_RECENT) {
      return;
    }

    const entries = [];
    for (const request of requests) {
      const response = await cache.match(request);
      let createdAt = "";
      try {
        createdAt = response ? (await response.json()).createdAt || "" : "";
      } catch {
        createdAt = "";
      }
      entries.push({ request, createdAt });
    }

    entries.sort((left, right) =>
      right.createdAt.localeCompare(left.createdAt),
    );

    for (const entry of entries.slice(MAX_RECENT)) {
      await cache.delete(entry.request);
    }
  } catch {
    // Cache storage is best-effort; push delivery must not fail because of it.
  }
}

async function markCachedClicked(id) {
  if (!id || !("caches" in self)) {
    return;
  }

  try {
    const cache = await caches.open(RECENT_CACHE);
    const key = cacheKey(id);
    const response = await cache.match(key);
    if (!response) {
      return;
    }

    const record = await response.json();
    if (!record.clickedAt) {
      record.clickedAt = new Date().toISOString();
      await cache.put(key, jsonResponse(record));
    }
  } catch {
    // Ignore cache failures.
  }
}

async function displayNotification(title, options) {
  try {
    await self.registration.showNotification(title, options);
  } catch {
    // Older iOS versions may reject unsupported options such as `navigate`.
    await self.registration.showNotification(title, {
      body: options.body,
      icon: options.icon,
      tag: options.tag,
      data: options.data,
    });
  }
}

async function updateBadge(count) {
  if (
    !("setAppBadge" in self.navigator) ||
    !Number.isInteger(count)
  ) {
    return;
  }

  try {
    if (count <= 0 && "clearAppBadge" in self.navigator) {
      await self.navigator.clearAppBadge();
    } else {
      await self.navigator.setAppBadge(count);
    }
  } catch {
    // Badging is optional.
  }
}

async function broadcast(message) {
  const windows = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  for (const client of windows) {
    client.postMessage(message);
  }
}

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    if (event.data) {
      payload = event.data.json();
    }
  } catch {
    try {
      payload = { body: event.data.text() };
    } catch {
      payload = {};
    }
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    payload = {};
  }

  const id = String(payload.id || crypto.randomUUID());
  const pageUrl = `${self.location.origin}/?open=${encodeURIComponent(id)}`;
  const navigateUrl = `${self.location.origin}/open/${encodeURIComponent(id)}`;
  const title = payload.title || DEFAULT_TITLE;

  const options = {
    body: payload.body || "",
    icon: payload.icon || DEFAULT_ICON,
    tag: payload.tag || `t3-${id}`,
    navigate: navigateUrl,
    data: {
      id,
      url: pageUrl,
      deepLink: payload.deepLink || "",
      universalLink: payload.universalLink || "",
    },
  };

  const record = {
    id,
    title,
    body: payload.body || "",
    eventType: payload.eventType || "notification",
    environmentLabel: payload.environmentLabel || "",
    projectName: payload.projectName || "",
    createdAt: payload.createdAt || new Date().toISOString(),
    receivedAt: new Date().toISOString(),
    clickedAt: null,
    deepLink: payload.deepLink || "",
    universalLink: payload.universalLink || "",
  };

  event.waitUntil(
    Promise.allSettled([
      displayNotification(title, options),
      updateBadge(payload.badgeCount),
      cacheNotification(record),
      broadcast({ type: "push-received", id }),
    ]),
  );
});

self.addEventListener("notificationclick", (event) => {
  const notification = event.notification;
  notification.close();

  const data = notification.data || {};
  const id = data.id || notification.tag || "";
  const target =
    data.url ||
    (id
      ? `${self.location.origin}/?open=${encodeURIComponent(id)}`
      : `${self.location.origin}/`);

  event.waitUntil(
    (async () => {
      await markCachedClicked(id);

      const windows = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });

      const existing = windows.find((client) => {
        try {
          return new URL(client.url).origin === self.location.origin;
        } catch {
          return false;
        }
      });

      if (existing) {
        try {
          const navigated = await existing.navigate(target);
          if (!navigated) {
            throw new Error("navigate failed");
          }
        } catch {
          existing.postMessage({ type: "notification-click", id, url: target });
        }
        try {
          await existing.focus();
        } catch {
          // Focus can fail if the window was closed in the meantime.
        }
        return;
      }

      await self.clients.openWindow(target);
    })(),
  );
});

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const oldEndpoint = event.oldSubscription?.endpoint || "";
        let subscription = event.newSubscription;

        if (!subscription) {
          const config = await fetch("/api/config", {
            cache: "no-store",
          }).then((response) => response.json());
          const padding = "=".repeat((4 - (config.vapidPublicKey.length % 4)) % 4);
          const base64 = `${config.vapidPublicKey}${padding}`
            .replace(/-/g, "+")
            .replace(/_/g, "/");
          const applicationServerKey = Uint8Array.from(
            atob(base64),
            (character) => character.charCodeAt(0),
          );
          subscription = await self.registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey,
          });
        }

        const json = subscription.toJSON();
        await fetch("/api/subscriptions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            endpoint: json.endpoint,
            keys: json.keys,
            deviceLabel: "自动续订",
          }),
        });

        if (oldEndpoint && oldEndpoint !== json.endpoint) {
          await fetch("/api/subscriptions", {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ endpoint: oldEndpoint }),
          });
        }
      } catch {
        // The page will re-sync the subscription next time it is opened.
      }
    })(),
  );
});
