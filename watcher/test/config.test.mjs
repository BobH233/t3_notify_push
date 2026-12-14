import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createEmptyConfig,
  loadConfig,
  loadState,
  normalizeConfig,
  resolveConfigPath,
  resolveStatePath,
  saveConfig,
  saveState,
  setPushConfig,
  upsertEnvironment,
} from "../src/config.mjs";
import { createEmptyState } from "../src/diffEngine.mjs";

test("config paths honor environment overrides", () => {
  assert.equal(
    resolveConfigPath({ T3_WEB_PUSH_CONFIG: "/tmp/custom/config.json" }),
    "/tmp/custom/config.json",
  );
  assert.equal(
    resolveStatePath("/tmp/custom/config.json", { T3_WEB_PUSH_STATE: "/tmp/custom/state.json" }),
    "/tmp/custom/state.json",
  );
  assert.equal(resolveStatePath("/tmp/custom/config.json", {}), "/tmp/custom/state.json");
});

test("normalizeConfig keeps valid environments and ignores malformed entries", () => {
  const config = normalizeConfig({
    version: 1,
    notifySubagents: true,
    push: { url: "https://push.example.com", adminToken: "admin" },
    environments: [
      {
        name: "Mac",
        environmentId: "env-1",
        environmentLabel: "Mac T3",
        runtimeFile: "~/.t3/userdata/server-runtime.json",
        accessToken: "token",
        tokenExpiresAt: "2026-01-01T00:00:00.000Z",
        enabled: true,
      },
      { name: "missing id" },
      null,
    ],
  });

  assert.equal(config.notifySubagents, true);
  assert.equal(config.push.url, "https://push.example.com");
  assert.equal(config.environments.length, 1);
  assert.equal(config.environments[0].environmentId, "env-1");
  assert.equal(config.environments[0].tokenType, "Bearer");
});

test("upsertEnvironment updates an existing environment by environmentId", () => {
  const config = createEmptyConfig();
  upsertEnvironment(config, {
    name: "Mac",
    environmentId: "env-1",
    environmentLabel: "Mac",
    url: "http://127.0.0.1:3773",
    accessToken: "one",
  });
  upsertEnvironment(config, {
    name: "Mac renamed",
    environmentId: "env-1",
    environmentLabel: "Mac T3",
    url: "http://127.0.0.1:3773",
    accessToken: "two",
  });

  assert.equal(config.environments.length, 1);
  assert.equal(config.environments[0].name, "Mac renamed");
  assert.equal(config.environments[0].accessToken, "two");
});

test("config round-trips with mode 0600 and push config is validated", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-watcher-config-"));
  const configPath = join(dir, "config.json");
  const statePath = join(dir, "state.json");

  try {
    const config = createEmptyConfig();
    setPushConfig(config, { url: "https://push.example.com/", adminToken: "admin" });
    upsertEnvironment(config, {
      name: "Mac",
      environmentId: "env-1",
      environmentLabel: "Mac",
      runtimeFile: "~/.t3/userdata/server-runtime.json",
      accessToken: "token",
      tokenExpiresAt: "2026-01-01T00:00:00.000Z",
    });

    await saveConfig(config, { configPath });
    const loaded = await loadConfig({ configPath });

    assert.equal(loaded.push.url, "https://push.example.com");
    assert.equal(loaded.environments[0].runtimeFile, "~/.t3/userdata/server-runtime.json");

    const mode = (await stat(configPath)).mode & 0o777;
    assert.equal(mode, 0o600);

    const state = createEmptyState();
    state.environments["env-1"] = { seededAt: "now", threads: {} };
    await saveState(state, { statePath });
    const loadedState = await loadState({ statePath });
    assert.ok(loadedState.environments["env-1"].seededAt);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadConfig returns null when missing and rejects invalid JSON", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-watcher-config-"));
  const configPath = join(dir, "config.json");

  try {
    assert.equal(await loadConfig({ configPath }), null);

    const { writeFile } = await import("node:fs/promises");
    await writeFile(configPath, "{not json");
    await assert.rejects(loadConfig({ configPath }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
