(() => {
  "use strict";

  const RECENT_CACHE = "t3-push-recent-v1";
  const MAX_RECENT = 20;

  const elements = {
    connectionStatus: document.getElementById("connection-status"),
    modePill: document.getElementById("mode-pill"),
    installCard: document.getElementById("install-card"),
    statusDot: document.getElementById("status-dot"),
    statusText: document.getElementById("status-text"),
    subscriptionMeta: document.getElementById("subscription-meta"),
    enableButton: document.getElementById("enable-button"),
    syncButton: document.getElementById("sync-button"),
    disableButton: document.getElementById("disable-button"),
    refreshButton: document.getElementById("refresh-button"),
    notificationList: document.getElementById("notification-list"),
    homeView: document.getElementById("home-view"),
    openView: document.getElementById("open-view"),
    openEyebrow: document.getElementById("open-eyebrow"),
    openTitle: document.getElementById("open-title"),
    openBody: document.getElementById("open-body"),
    openBadges: document.getElementById("open-badges"),
    openDeepLink: document.getElementById("open-deep-link"),
    openUniversalLink: document.getElementById("open-universal-link"),
    openHint: document.getElementById("open-hint"),
  };

  const isIOS =
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const isStandalone =
    window.matchMedia("(display-mode: standalone)").matches ||
    window.navigator.standalone === true;

  const pushSupported =
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window;

  let registration = null;
  let config = null;
  let applicationServerKey = null;
  let busy = false;
  let autoOpenAttempted = false;

  function setStatus(message, tone = "idle") {
    elements.statusText.textContent = message;
    elements.statusDot.classList.remove("is-ok", "is-warn", "is-error");
    if (tone !== "idle") {
      elements.statusDot.classList.add(`is-${tone}`);
    }
    elements.connectionStatus.textContent =
      tone === "ok"
        ? "已连接"
        : tone === "error"
          ? "连接异常"
          : tone === "warn"
            ? "需要注意"
            : "已连接";
  }

  function setBusy(value) {
    busy = value;
    for (const button of [
      elements.enableButton,
      elements.syncButton,
      elements.disableButton,
    ]) {
      button.disabled = value;
    }
  }

  function updateMode() {
    if (isStandalone) {
      elements.modePill.textContent = "主屏幕 App";
      elements.modePill.classList.add("is-standalone");
    } else if (isIOS) {
      elements.modePill.textContent = "Safari";
    } else {
      elements.modePill.textContent = "浏览器";
    }
    elements.installCard.hidden = !(isIOS && !isStandalone);
  }

  function base64UrlToBytes(value) {
    const padding = "=".repeat((4 - (value.length % 4)) % 4);
    const base64 = `${value}${padding}`
      .replace(/-/g, "+")
      .replace(/_/g, "/");
    const raw = atob(base64);
    const bytes = new Uint8Array(raw.length);
    for (let index = 0; index < raw.length; index += 1) {
      bytes[index] = raw.charCodeAt(index);
    }
    return bytes;
  }

  async function requestJson(pathname, options = {}) {
    const response = await fetch(pathname, {
      cache: "no-store",
      ...options,
    });

    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }

    if (!response.ok) {
      throw new Error(data?.error || `请求失败（${response.status}）`);
    }

    return data;
  }

  function deviceLabel() {
    const platform = isIOS
      ? "iPhone / iPad"
      : /Mac/.test(navigator.platform)
        ? "Mac"
        : "桌面设备";
    return `${platform}${isStandalone ? " · 主屏幕" : ""}`;
  }

  async function ensureRegistration() {
    if (!pushSupported) {
      throw new Error("当前浏览器不支持 Web Push");
    }

    if (!registration) {
      registration = await navigator.serviceWorker.register("/sw.js", {
        scope: "/",
      });
      await navigator.serviceWorker.ready;
    }

    return registration;
  }

  async function getSubscription() {
    if (!registration?.pushManager) {
      return null;
    }

    try {
      return await registration.pushManager.getSubscription();
    } catch {
      return null;
    }
  }

  async function loadConfig() {
    config = await requestJson("/api/config");
    applicationServerKey = base64UrlToBytes(config.vapidPublicKey);
    return config;
  }

  async function saveSubscription(subscription) {
    const json = subscription.toJSON();
    const result = await requestJson("/api/subscriptions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        endpoint: json.endpoint,
        keys: json.keys,
        deviceLabel: deviceLabel(),
      }),
    });

    if (config && Number.isInteger(result?.subscriptionCount)) {
      config.subscriptionCount = result.subscriptionCount;
    }
  }

  async function subscribeToPush() {
    if (isIOS && !isStandalone) {
      updateMode();
      throw new Error("请先在 Safari 中添加到主屏幕，再从主屏幕打开");
    }

    const permissionPromise = Notification.requestPermission();
    await ensureRegistration();
    const permission = await permissionPromise;

    if (permission !== "granted") {
      throw new Error("通知权限未开启，请在系统设置中允许通知");
    }

    let subscription = await getSubscription();
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey,
      });
    }

    await saveSubscription(subscription);
    await loadConfig();
    return subscription;
  }

  async function refreshState() {
    updateMode();

    if (!pushSupported) {
      setStatus("当前浏览器不支持 Web Push，请使用 iOS 主屏幕 App", "error");
      elements.enableButton.hidden = false;
      elements.enableButton.disabled = true;
      elements.syncButton.hidden = true;
      elements.disableButton.hidden = true;
      elements.subscriptionMeta.textContent = "";
      return;
    }

    if (!config) {
      await loadConfig();
    }

    const subscription = await getSubscription();
    const permission = Notification.permission;
    const count = config?.subscriptionCount ?? 0;

    elements.enableButton.disabled = false;

    if (subscription) {
      setStatus("已连接 · 本设备已订阅通知", "ok");
      elements.enableButton.hidden = true;
      elements.syncButton.hidden = false;
      elements.disableButton.hidden = false;
    } else if (permission === "denied") {
      setStatus("通知权限已被拒绝，请在系统设置中重新允许", "error");
      elements.enableButton.hidden = false;
      elements.syncButton.hidden = true;
      elements.disableButton.hidden = true;
    } else {
      setStatus(
        isIOS && !isStandalone
          ? "请先添加到主屏幕，再从主屏幕打开"
          : "尚未订阅通知",
        isIOS && !isStandalone ? "warn" : "idle",
      );
      elements.enableButton.hidden = false;
      elements.syncButton.hidden = true;
      elements.disableButton.hidden = true;
    }

    const permissionLabel =
      permission === "granted"
        ? "系统通知已允许"
        : permission === "denied"
          ? "系统通知已拒绝"
          : "系统通知尚未允许";
    elements.subscriptionMeta.textContent = `${count} 台设备已订阅 · ${permissionLabel}`;
  }

  async function readRecentNotifications() {
    if (!("caches" in window)) {
      return [];
    }

    try {
      const cache = await caches.open(RECENT_CACHE);
      const requests = await cache.keys();
      const records = [];

      for (const request of requests) {
        const response = await cache.match(request);
        if (!response) {
          continue;
        }
        try {
          records.push(await response.json());
        } catch {
          // Ignore malformed cache entries.
        }
      }

      records.sort((left, right) =>
        String(right.createdAt || "").localeCompare(
          String(left.createdAt || ""),
        ),
      );
      return records.slice(0, MAX_RECENT);
    } catch {
      return [];
    }
  }

  function formatTime(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return "";
    }

    const difference = Date.now() - date.getTime();
    if (difference < 60_000) {
      return "刚刚";
    }
    if (difference < 3_600_000) {
      return `${Math.floor(difference / 60_000)} 分钟前`;
    }
    if (difference < 86_400_000) {
      return `${Math.floor(difference / 3_600_000)} 小时前`;
    }
    return date.toLocaleString("zh-CN", {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function createNotificationItem(record) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "notification-item";
    button.addEventListener("click", () => {
      window.location.assign(`/?open=${encodeURIComponent(record.id)}`);
    });

    const titleRow = document.createElement("div");
    titleRow.className = "notification-title";
    if (!record.clickedAt) {
      const dot = document.createElement("span");
      dot.className = "unread-dot";
      dot.setAttribute("aria-label", "未读");
      titleRow.append(dot);
    }
    const title = document.createElement("span");
    title.textContent = record.title || "T3 通知";
    titleRow.append(title);
    button.append(titleRow);

    if (record.body) {
      const body = document.createElement("div");
      body.className = "notification-body";
      body.textContent = record.body;
      button.append(body);
    }

    const meta = document.createElement("div");
    meta.className = "notification-meta";

    const time = document.createElement("span");
    time.textContent = formatTime(record.createdAt);
    if (time.textContent) {
      meta.append(time);
    }

    for (const label of [
      record.projectName,
      record.environmentLabel,
      record.eventType,
    ]) {
      if (!label) {
        continue;
      }
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = label;
      meta.append(badge);
    }

    if (meta.childElementCount > 0) {
      button.append(meta);
    }

    item.append(button);
    return item;
  }

  async function renderRecentNotifications() {
    const records = await readRecentNotifications();
    elements.notificationList.replaceChildren();

    if (records.length === 0) {
      const empty = document.createElement("li");
      empty.className = "empty-state";
      empty.textContent = "还没有收到通知";
      elements.notificationList.append(empty);
      return;
    }

    for (const record of records) {
      elements.notificationList.append(createNotificationItem(record));
    }
  }

  function addBadge(label) {
    if (!label) {
      return;
    }
    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = label;
    elements.openBadges.append(badge);
  }

  function renderLanding(record) {
    document.title = `${record.title || "通知"} · T3 Push`;
    elements.openTitle.textContent = record.title || "T3 通知";
    elements.openBody.textContent = record.body || "这条通知没有正文。";

    elements.openBadges.replaceChildren();
    addBadge(record.projectName);
    addBadge(record.environmentLabel);
    addBadge(record.eventType);

    if (record.environmentLabel || record.projectName) {
      elements.openEyebrow.textContent = "来自 T3 Code";
    } else {
      elements.openEyebrow.textContent = "T3 Code 通知";
    }

    const deepLink = record.deepLink || "t3code://";
    elements.openDeepLink.href = deepLink;

    if (record.universalLink) {
      elements.openUniversalLink.href = record.universalLink;
      elements.openUniversalLink.hidden = false;
    } else {
      elements.openUniversalLink.hidden = true;
    }

    if (!autoOpenAttempted) {
      autoOpenAttempted = true;
      window.setTimeout(() => {
        window.location.href = deepLink;
      }, 600);
    }
  }

  async function showLanding(id) {
    elements.homeView.hidden = true;
    elements.openView.hidden = false;
    document.title = "正在打开 · T3 Push";

    // The /open route records clickedAt for notifications opened by the
    // service worker, which lands directly on /?open=<id>.
    fetch(`/open/${encodeURIComponent(id)}`, {
      redirect: "manual",
      cache: "no-store",
    }).catch(() => {});

    try {
      const record = await requestJson(
        `/api/notifications/${encodeURIComponent(id)}`,
      );
      renderLanding(record);
    } catch (error) {
      elements.openTitle.textContent = "通知已过期";
      elements.openBody.textContent = "这条通知的记录已不存在，可能已被清理。";
      elements.openDeepLink.hidden = true;
      elements.openUniversalLink.hidden = true;
      elements.openHint.textContent = error.message;
    }
  }

  async function runAction(action) {
    if (busy) {
      return;
    }

    setBusy(true);
    try {
      await action();
    } catch (error) {
      setStatus(error?.message || "操作失败，请稍后重试", "error");
    } finally {
      setBusy(false);
    }
  }

  function bindActions() {
    elements.enableButton.addEventListener("click", () =>
      runAction(async () => {
        setStatus("正在向系统申请通知权限…", "warn");
        await subscribeToPush();
        setStatus("通知已开启 · 本设备已订阅", "ok");
        await refreshState();
      }),
    );

    elements.syncButton.addEventListener("click", () =>
      runAction(async () => {
        setStatus("正在重新同步订阅…", "warn");
        const subscription = await subscribeToPush();
        await saveSubscription(subscription);
        setStatus("订阅已重新同步", "ok");
        await refreshState();
      }),
    );

    elements.disableButton.addEventListener("click", () =>
      runAction(async () => {
        const subscription = await getSubscription();
        if (!subscription) {
          await refreshState();
          return;
        }

        if (
          !window.confirm(
            "确定要取消本设备的通知订阅吗？取消后将不再收到推送。",
          )
        ) {
          return;
        }

        setStatus("正在取消订阅…", "warn");
        await requestJson("/api/subscriptions", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ endpoint: subscription.endpoint }),
        });
        await subscription.unsubscribe();
        await loadConfig();
        setStatus("已取消订阅，可随时重新开启", "warn");
        await refreshState();
      }),
    );

    elements.refreshButton.addEventListener("click", () =>
      runAction(async () => {
        await Promise.all([refreshState(), renderRecentNotifications()]);
      }),
    );

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener("message", (event) => {
        if (
          event.data?.type === "push-received" ||
          event.data?.type === "notification-click"
        ) {
          renderRecentNotifications();
        }

        if (event.data?.type === "notification-click" && event.data.url) {
          try {
            const target = new URL(event.data.url, window.location.origin);
            if (
              target.origin === window.location.origin &&
              target.href !== window.location.href
            ) {
              window.location.assign(target.href);
            }
          } catch {
            // Ignore malformed navigation messages.
          }
        }
      });
    }
  }

  async function init() {
    bindActions();
    updateMode();

    const id = new URLSearchParams(window.location.search).get("open");
    if (id) {
      await showLanding(id);
    }

    if (pushSupported) {
      try {
        await ensureRegistration();
      } catch (error) {
        console.error(error);
      }
    }

    try {
      await refreshState();
    } catch (error) {
      setStatus(error?.message || "无法连接推送服务", "error");
    }

    await renderRecentNotifications();
  }

  init();
})();
