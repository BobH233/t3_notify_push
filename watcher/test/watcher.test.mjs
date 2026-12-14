import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { silentLogger } from "../src/logger.mjs";
import { runWatcher } from "../src/watcher.mjs";

function jsonResponse(body, { status = 200 } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("watcher seeds baseline, pushes exactly one completion, and persists state", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-watcher-e2e-"));
  const configPath = join(dir, "config.json");
  const statePath = join(dir, "state.json");

  try {
    await writeFile(
      configPath,
      JSON.stringify({
        version: 1,
        push: { url: "https://push.test", adminToken: "admin-token" },
        notifySubagents: false,
        environments: [
          {
            name: "Mac T3",
            environmentId: "env-1",
            environmentLabel: "Mac T3",
            url: "http://127.0.0.1:3773",
            accessToken: "access-token",
            tokenType: "Bearer",
            tokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            enabled: true,
          },
        ],
      }),
    );

    let snapshot = {
      projects: [{ id: "p1", title: "Web App" }],
      threads: [
        {
          id: "t1",
          title: "Fix login",
          projectId: "p1",
          status: "running",
          activeRunId: "run-1",
          latestRunId: "run-1",
        },
      ],
    };

    const notifications = [];
    const fetchImpl = async (url, init = {}) => {
      if (url === "http://127.0.0.1:3773/api/orchestration/shell") {
        return jsonResponse(snapshot);
      }
      if (url === "https://push.test/api/notify") {
        notifications.push(JSON.parse(init.body));
        return jsonResponse({ ok: true });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    await runWatcher({
      configPath,
      statePath,
      once: true,
      fetchImpl,
      logger: silentLogger,
    });
    assert.equal(notifications.length, 0);

    const saved = JSON.parse(await readFile(statePath, "utf8"));
    assert.ok(saved.environments["env-1"].seededAt);

    snapshot = {
      projects: [{ id: "p1", title: "Web App" }],
      threads: [
        {
          id: "t1",
          title: "Fix login",
          projectId: "p1",
          status: "idle",
          activeRunId: null,
          latestRunId: "run-1",
          latestRunCompletedAt: "2026-01-01T00:00:00.000Z",
          latestVisibleMessage: { role: "assistant", text: "Tests pass." },
        },
      ],
    };

    await runWatcher({
      configPath,
      statePath,
      once: true,
      fetchImpl,
      logger: silentLogger,
    });

    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].eventType, "complete");
    assert.equal(notifications[0].projectName, "Web App");
    assert.equal(notifications[0].body, "Tests pass.");
    assert.ok(notifications[0].title.startsWith("✅ 任务完成"));

    // A third run sees the same snapshot and must not duplicate the push.
    await runWatcher({
      configPath,
      statePath,
      once: true,
      fetchImpl,
      logger: silentLogger,
    });
    assert.equal(notifications.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
