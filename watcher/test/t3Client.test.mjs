import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ACCESS_TOKEN_TYPE,
  BOOTSTRAP_TOKEN_TYPE,
  DEFAULT_CLIENT_LABEL,
  DEFAULT_SCOPE,
  T3ClientError,
  TOKEN_EXCHANGE_GRANT,
  ensureFreshToken,
  exchangePairingToken,
  fetchEnvironmentDescriptor,
  fetchShellSnapshot,
  readRuntimeFileBaseUrl,
  renewAccessToken,
  resolveEnvironmentBaseUrl,
  runtimeDescriptorBaseUrl,
  shouldRenewToken,
  tokenExpiresAtFromNow,
  tokenIsExpired,
} from "../src/t3Client.mjs";

function jsonResponse(body, { status = 200 } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("exchangePairingToken posts the OAuth token-exchange form", async () => {
  let captured;
  const fetchImpl = async (url, init) => {
    captured = { url, init };
    return jsonResponse({
      access_token: "access-123",
      issued_token_type: ACCESS_TOKEN_TYPE,
      token_type: "Bearer",
      expires_in: 3600,
      scope: "orchestration:read",
    });
  };

  const result = await exchangePairingToken(
    "http://127.0.0.1:3773/",
    "  pairing-token  ",
    { fetchImpl },
  );

  assert.equal(captured.url, "http://127.0.0.1:3773/oauth/token");
  assert.equal(captured.init.method, "POST");
  assert.equal(captured.init.headers["Content-Type"], "application/x-www-form-urlencoded");

  const body = new URLSearchParams(captured.init.body);
  assert.equal(body.get("grant_type"), TOKEN_EXCHANGE_GRANT);
  assert.equal(body.get("subject_token"), "pairing-token");
  assert.equal(body.get("subject_token_type"), BOOTSTRAP_TOKEN_TYPE);
  assert.equal(body.get("requested_token_type"), ACCESS_TOKEN_TYPE);
  assert.equal(body.get("scope"), DEFAULT_SCOPE);
  assert.equal(body.get("client_label"), DEFAULT_CLIENT_LABEL);

  assert.deepEqual(result, {
    access_token: "access-123",
    token_type: "Bearer",
    expires_in: 3600,
    scope: "orchestration:read",
  });
});

test("renewAccessToken exchanges the access token itself", async () => {
  let captured;
  const fetchImpl = async (url, init) => {
    captured = { url, init };
    return jsonResponse({
      access_token: "access-456",
      token_type: "Bearer",
      expires_in: 1800,
      scope: "orchestration:read",
    });
  };

  const result = await renewAccessToken("http://127.0.0.1:3773", "access-123", {
    fetchImpl,
  });

  const body = new URLSearchParams(captured.init.body);
  assert.equal(body.get("subject_token"), "access-123");
  assert.equal(body.get("subject_token_type"), ACCESS_TOKEN_TYPE);
  assert.equal(body.get("scope"), null);
  assert.equal(result.access_token, "access-456");
  assert.equal(result.expires_in, 1800);
});

test("token expiry helpers renew within the ten minute window", () => {
  const now = 1_700_000_000_000;

  assert.equal(shouldRenewToken(new Date(now + 9 * 60_000).toISOString(), now), true);
  assert.equal(shouldRenewToken(new Date(now + 11 * 60_000).toISOString(), now), false);
  assert.equal(shouldRenewToken(null, now), true);
  assert.equal(shouldRenewToken("not-a-date", now), true);

  assert.equal(tokenIsExpired(new Date(now - 1000).toISOString(), now), true);
  assert.equal(tokenIsExpired(new Date(now + 60_000).toISOString(), now), false);

  assert.equal(
    tokenExpiresAtFromNow(3600, now),
    new Date(now + 3_600_000).toISOString(),
  );
});

test("ensureFreshToken leaves a healthy token alone", async () => {
  const now = 1_700_000_000_000;
  let calls = 0;
  const result = await ensureFreshToken(
    "http://127.0.0.1:3773",
    {
      accessToken: "still-good",
      tokenType: "Bearer",
      tokenExpiresAt: new Date(now + 30 * 60_000).toISOString(),
    },
    {
      now,
      fetchImpl: async () => {
        calls += 1;
        throw new Error("should not be called");
      },
    },
  );

  assert.equal(calls, 0);
  assert.equal(result.renewed, false);
  assert.equal(result.accessToken, "still-good");
});

test("ensureFreshToken renews an expiring token and computes the new expiry", async () => {
  const now = 1_700_000_000_000;
  let requestedUrl = null;

  const result = await ensureFreshToken(
    "http://127.0.0.1:3773",
    {
      accessToken: "old-token",
      tokenType: "Bearer",
      tokenExpiresAt: new Date(now + 60_000).toISOString(),
    },
    {
      now,
      fetchImpl: async (url) => {
        requestedUrl = url;
        return jsonResponse({
          access_token: "new-token",
          token_type: "Bearer",
          expires_in: 3600,
          scope: "orchestration:read",
        });
      },
    },
  );

  assert.equal(requestedUrl, "http://127.0.0.1:3773/oauth/token");
  assert.equal(result.renewed, true);
  assert.equal(result.accessToken, "new-token");
  assert.equal(result.tokenExpiresAt, new Date(now + 3_600_000).toISOString());
});

test("fetchEnvironmentDescriptor reads the well-known endpoint", async () => {
  let captured;
  const descriptor = await fetchEnvironmentDescriptor("http://127.0.0.1:3773/", {
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return jsonResponse({
        environmentId: "env-123",
        label: "Mac Desktop",
        serverVersion: "0.1.16",
      });
    },
  });

  assert.equal(captured.url, "http://127.0.0.1:3773/.well-known/t3/environment");
  assert.equal(captured.init.method, "GET");
  assert.equal(descriptor.environmentId, "env-123");
  assert.equal(descriptor.label, "Mac Desktop");
  assert.equal(descriptor.serverVersion, "0.1.16");
});

test("fetchEnvironmentDescriptor rejects descriptors without an environmentId", async () => {
  await assert.rejects(
    fetchEnvironmentDescriptor("http://127.0.0.1:3773", {
      fetchImpl: async () => jsonResponse({ label: "no id" }),
    }),
    T3ClientError,
  );
});

test("fetchShellSnapshot sends the bearer token and returns arrays", async () => {
  let captured;
  const snapshot = await fetchShellSnapshot("http://127.0.0.1:3773", "access-123", {
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return jsonResponse({
        projects: [{ id: "p1", title: "Web App" }],
        threads: [{ id: "t1", status: "idle" }],
      });
    },
  });

  assert.equal(captured.url, "http://127.0.0.1:3773/api/orchestration/shell");
  assert.equal(captured.init.method, "GET");
  assert.equal(captured.init.headers.Authorization, "Bearer access-123");
  assert.deepEqual(snapshot, {
    projects: [{ id: "p1", title: "Web App" }],
    threads: [{ id: "t1", status: "idle" }],
  });
});

test("fetchShellSnapshot unwraps snapshot envelopes and compact shells", async () => {
  const wrapped = await fetchShellSnapshot("http://127.0.0.1:3773", "token", {
    fetchImpl: async () =>
      jsonResponse({
        kind: "snapshot",
        snapshot: { projects: [{ id: "p1" }], threads: [{ id: "t1" }] },
      }),
  });
  assert.equal(wrapped.threads.length, 1);

  const compact = await fetchShellSnapshot("http://127.0.0.1:3773", "token", {
    fetchImpl: async () => jsonResponse({ compactShell: true }),
  });
  assert.deepEqual(compact, { projects: [], threads: [] });

  const partiallyCompact = await fetchShellSnapshot("http://127.0.0.1:3773", "token", {
    fetchImpl: async () => jsonResponse({ compactShell: true, threads: [{ id: "t1" }] }),
  });
  assert.deepEqual(partiallyCompact, { projects: [], threads: [{ id: "t1" }] });
});

test("fetchShellSnapshot rejects a response without shell arrays", async () => {
  await assert.rejects(
    fetchShellSnapshot("http://127.0.0.1:3773", "token", {
      fetchImpl: async () => jsonResponse({ kind: "cursor" }),
    }),
    T3ClientError,
  );
});

test("runtime file URLs resolve port, url, baseUrl, and origin dynamically", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-watcher-runtime-"));
  const runtimeFile = join(dir, "server-runtime.json");

  try {
    await writeFile(
      runtimeFile,
      JSON.stringify({ version: 1, host: "127.0.0.1", port: 3773 }),
    );
    assert.equal(readRuntimeFileBaseUrl(runtimeFile), "http://127.0.0.1:3773");

    await writeFile(
      runtimeFile,
      JSON.stringify({ version: 1, host: "127.0.0.1", port: 4999, origin: "http://127.0.0.1:4999" }),
    );
    assert.equal(readRuntimeFileBaseUrl(runtimeFile), "http://127.0.0.1:4999");

    assert.equal(
      runtimeDescriptorBaseUrl({ baseUrl: "https://desktop.example.com/" }),
      "https://desktop.example.com",
    );
    assert.equal(
      runtimeDescriptorBaseUrl({ url: "http://127.0.0.1:5555" }),
      "http://127.0.0.1:5555",
    );
    assert.equal(
      runtimeDescriptorBaseUrl({ host: "0.0.0.0", port: 1234 }),
      "http://127.0.0.1:1234",
    );
    assert.equal(
      runtimeDescriptorBaseUrl({ origin: "http://127.0.0.1:8888" }),
      "http://127.0.0.1:8888",
    );

    const environment = { runtimeFile };
    assert.equal(resolveEnvironmentBaseUrl(environment), "http://127.0.0.1:4999");

    // The daemon re-resolves this on every poll; a Desktop port change must be
    // picked up without restarting the watcher.
    await writeFile(
      runtimeFile,
      JSON.stringify({ version: 1, host: "127.0.0.1", port: 5111 }),
    );
    assert.equal(resolveEnvironmentBaseUrl(environment), "http://127.0.0.1:5111");

    await assert.rejects(
      async () => readRuntimeFileBaseUrl(join(dir, "missing.json")),
      T3ClientError,
    );
    await assert.rejects(async () => runtimeDescriptorBaseUrl({ host: "127.0.0.1" }), T3ClientError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveEnvironmentBaseUrl prefers runtimeFile over a fixed url", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-watcher-precedence-"));
  const runtimeFile = join(dir, "server-runtime.json");

  try {
    await writeFile(runtimeFile, JSON.stringify({ port: 4444, host: "127.0.0.1" }));
    assert.equal(
      resolveEnvironmentBaseUrl({
        url: "http://127.0.0.1:1111",
        runtimeFile,
        environmentId: "env",
      }),
      "http://127.0.0.1:4444",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("token exchange errors surface status without leaking the subject token", async () => {
  let error;
  try {
    await exchangePairingToken("http://127.0.0.1:3773", "super-secret-pairing-token", {
      fetchImpl: async () =>
        jsonResponse(
          { error: "invalid_grant", error_description: "Bootstrap token is invalid" },
          { status: 400 },
        ),
    });
  } catch (caught) {
    error = caught;
  }

  assert.ok(error instanceof T3ClientError);
  assert.equal(error.status, 400);
  assert.ok(error.message.includes("400"));
  assert.ok(error.message.includes("invalid_grant"));
  assert.ok(!error.message.includes("super-secret-pairing-token"));
});
