import assert from "node:assert/strict";
import test from "node:test";

import {
  DiffEngine,
  EVENT_PREFIXES,
  classifyPendingRuntimeRequest,
  createEmptyState,
  normalizeThread,
  shouldIgnoreRequest,
} from "../src/diffEngine.mjs";

const ENV = {
  environmentId: "env-mac",
  environmentLabel: "Mac T3",
  name: "Mac T3",
};

function project(id, title, workspaceRoot = `/code/${id}`) {
  return { id, title, workspaceRoot };
}

function thread(id, overrides = {}) {
  return {
    id,
    title: `Thread ${id}`,
    status: "idle",
    ...overrides,
  };
}

function snapshot(threads, projects = []) {
  return { projects, threads };
}

function completedThread(id, overrides = {}) {
  return thread(id, {
    status: "idle",
    activeRunId: null,
    latestRunId: `run-${id}-1`,
    latestRunCompletedAt: "2026-01-01T00:00:10.000Z",
    latestVisibleMessage: { role: "assistant", text: "All done." },
    ...overrides,
  });
}

test("first snapshot seeds the baseline without firing historical notifications", () => {
  const engine = new DiffEngine();
  const historical = snapshot(
    [
      thread("active", {
        status: "running",
        activeRunId: "run-active",
        latestRunId: "run-active",
      }),
      completedThread("done"),
      thread("approval", {
        status: "waiting",
        activeRunId: "run-approval",
        latestRunId: "run-approval",
        pendingRuntimeRequest: { id: "req-approval", kind: "approval", blocking: true },
      }),
      thread("error", {
        status: "failed",
        latestRunId: "run-error",
        lastError: "historical failure",
      }),
    ],
    [project("p1", "Web App")],
  );

  assert.deepEqual(engine.processSnapshot(ENV, historical), []);
  assert.deepEqual(engine.processSnapshot(ENV, historical), []);
});

test("active thread transitioning to idle emits a complete event with a preview", () => {
  const engine = new DiffEngine();
  const running = snapshot([
    thread("t1", {
      title: "Fix login",
      projectId: "p1",
      status: "running",
      activeRunId: "run-1",
      latestRunId: "run-1",
    }),
  ], [project("p1", "Web App")]);

  engine.processSnapshot(ENV, running);

  const finished = snapshot([
    completedThread("t1", {
      title: "Fix login",
      projectId: "p1",
      latestRunId: "run-1",
      latestVisibleMessage: {
        role: "assistant",
        text: "  All done.   Tests pass.  ",
      },
    }),
  ], [project("p1", "Web App")]);

  const events = engine.processSnapshot(ENV, finished);
  assert.equal(events.length, 1);

  const event = events[0];
  assert.equal(event.eventType, "complete");
  assert.equal(event.environmentId, "env-mac");
  assert.equal(event.environmentLabel, "Mac T3");
  assert.equal(event.projectName, "Web App");
  assert.equal(event.threadId, "t1");
  assert.equal(event.threadTitle, "Fix login");
  assert.ok(event.title.startsWith(EVENT_PREFIXES.complete));
  assert.ok(event.title.includes("Fix login"));
  assert.equal(event.body, "All done. Tests pass.");
  assert.ok(event.tag.includes("t1"));
  assert.ok(event.tag.includes("complete"));

  assert.deepEqual(engine.processSnapshot(ENV, finished), []);
});

test("a later completed run while idle emits another complete event", () => {
  const engine = new DiffEngine();
  engine.processSnapshot(ENV, snapshot([completedThread("t1")]));

  const nextRun = snapshot([
    completedThread("t1", {
      latestRunId: "run-t1-2",
      latestRunCompletedAt: "2026-01-01T01:00:00.000Z",
      latestVisibleMessage: { role: "assistant", text: "Second pass finished." },
    }),
  ]);

  const events = engine.processSnapshot(ENV, nextRun);
  assert.equal(events.length, 1);
  assert.equal(events[0].eventType, "complete");
  assert.equal(events[0].body, "Second pass finished.");
});

test("quiet and background-wake completions are skipped", () => {
  const engine = new DiffEngine();
  const running = snapshot([
    thread("quiet", { status: "running", activeRunId: "r1", latestRunId: "r1" }),
    thread("bg", { status: "running", activeRunId: "r2", latestRunId: "r2" }),
  ]);
  engine.processSnapshot(ENV, running);

  const events = engine.processSnapshot(
    ENV,
    snapshot([
      completedThread("quiet", { latestRunQuiet: true }),
      completedThread("bg", { latestRunBackgroundWake: true }),
    ]),
  );

  assert.deepEqual(events, []);
});

test("delegated subagent completions are skipped unless notifySubagents is enabled", () => {
  const subagent = thread("child", {
    status: "running",
    activeRunId: "run-child",
    latestRunId: "run-child",
    delegatedFrom: { threadId: "parent" },
  });

  const engine = new DiffEngine();
  engine.processSnapshot(ENV, snapshot([subagent]));
  const skipped = engine.processSnapshot(
    ENV,
    snapshot([
      completedThread("child", {
        delegatedFrom: { threadId: "parent" },
        latestRunId: "run-child",
      }),
    ]),
  );
  assert.deepEqual(skipped, []);

  const allowingEngine = new DiffEngine({ notifySubagents: true });
  allowingEngine.processSnapshot(ENV, snapshot([subagent]));
  const events = allowingEngine.processSnapshot(
    ENV,
    snapshot([
      completedThread("child", {
        delegatedFrom: { threadId: "parent" },
        latestRunId: "run-child",
      }),
    ]),
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].eventType, "complete");
});

test("approval, secret, and input requests use the right event types and prefixes", () => {
  const engine = new DiffEngine();
  engine.processSnapshot(
    ENV,
    snapshot([
      thread("a"),
      thread("b"),
      thread("c"),
      thread("d"),
      thread("e"),
      thread("f"),
    ]),
  );

  const events = engine.processSnapshot(
    ENV,
    snapshot([
      thread("a", {
        status: "waiting",
        activeRunId: "ra",
        pendingRuntimeRequest: { id: "req-a", kind: "command_approval", blocking: true },
      }),
      thread("b", {
        status: "waiting",
        activeRunId: "rb",
        pendingRuntimeRequest: { id: "req-b", kind: "secret_request", blocking: true },
      }),
      thread("c", {
        status: "waiting",
        activeRunId: "rc",
        pendingRuntimeRequest: { id: "req-c", kind: "user_input", blocking: true },
      }),
      thread("d", {
        status: "waiting",
        activeRunId: "rd",
        pendingRuntimeRequest: { id: "req-d", kind: "command", blocking: true },
      }),
      thread("e", {
        status: "waiting",
        activeRunId: "re",
        pendingRuntimeRequest: { id: "req-e", kind: "auth_refresh" },
      }),
      thread("f", {
        status: "waiting",
        activeRunId: "rf",
        pendingRuntimeRequest: { id: "req-f", kind: "plan" },
      }),
    ]),
  );

  const byThread = new Map(events.map((event) => [event.threadId, event]));

  assert.equal(byThread.get("a").eventType, "approval");
  assert.ok(byThread.get("a").title.startsWith(EVENT_PREFIXES.approval));

  assert.equal(byThread.get("b").eventType, "secret");
  assert.ok(byThread.get("b").title.startsWith(EVENT_PREFIXES.secret));

  assert.equal(byThread.get("c").eventType, "input");
  assert.ok(byThread.get("c").title.startsWith(EVENT_PREFIXES.input));

  assert.equal(byThread.get("d").eventType, "approval");
  assert.equal(byThread.get("e").eventType, "secret");
  assert.equal(byThread.get("f").eventType, "input");
});

test("non-blocking requests are ignored unless userOnly is true", () => {
  const engine = new DiffEngine();
  engine.processSnapshot(
    ENV,
    snapshot([thread("ignored"), thread("user-only"), thread("default")]),
  );

  const events = engine.processSnapshot(
    ENV,
    snapshot([
      thread("ignored", {
        status: "waiting",
        activeRunId: "r1",
        pendingRuntimeRequest: {
          id: "req-ignored",
          kind: "approval",
          blocking: false,
          userOnly: false,
        },
      }),
      thread("user-only", {
        status: "waiting",
        activeRunId: "r2",
        pendingRuntimeRequest: {
          id: "req-user",
          kind: "approval",
          blocking: false,
          userOnly: true,
        },
      }),
      thread("default", {
        status: "waiting",
        activeRunId: "r3",
        pendingRuntimeRequest: { id: "req-default", kind: "user_input" },
      }),
    ]),
  );

  assert.deepEqual(
    events.map((event) => event.threadId).sort(),
    ["default", "user-only"],
  );
});

test("pending request IDs are deduplicated across restarts and reappearance", () => {
  const engine = new DiffEngine();
  engine.processSnapshot(ENV, snapshot([thread("t1")]));

  const pending = snapshot([
    thread("t1", {
      status: "waiting",
      activeRunId: "r1",
      pendingRuntimeRequest: { id: "req-1", kind: "approval", blocking: true },
    }),
  ]);

  const first = engine.processSnapshot(ENV, pending);
  assert.equal(first.length, 1);

  const restored = new DiffEngine({ state: engine.exportState() });
  assert.deepEqual(restored.processSnapshot(ENV, pending), []);

  // Request disappears, then the same request id comes back.
  assert.deepEqual(
    restored.processSnapshot(ENV, snapshot([thread("t1", { status: "running", activeRunId: "r1" })])),
    [],
  );
  assert.deepEqual(restored.processSnapshot(ENV, pending), []);
});

test("active to idle still notifies when run ids are missing", () => {
  const engine = new DiffEngine();
  engine.processSnapshot(ENV, snapshot([thread("t1", { status: "running", activeRunId: "r1" })]));

  const events = engine.processSnapshot(ENV, snapshot([thread("t1", { status: "idle" })]));
  assert.equal(events.length, 1);
  assert.equal(events[0].eventType, "complete");

  assert.deepEqual(
    engine.processSnapshot(ENV, snapshot([thread("t1", { status: "idle" })])),
    [],
  );
});

test("an active run completing with the same run id and no completion timestamp notifies", () => {
  const engine = new DiffEngine();
  engine.processSnapshot(
    ENV,
    snapshot([
      thread("t1", {
        status: "running",
        activeRunId: "run-1",
        latestRunId: "run-1",
        latestRunCompletedAt: null,
      }),
    ]),
  );

  const events = engine.processSnapshot(
    ENV,
    snapshot([
      thread("t1", {
        status: "idle",
        activeRunId: null,
        latestRunId: "run-1",
        latestRunCompletedAt: null,
      }),
    ]),
  );

  assert.equal(events.length, 1);
  assert.equal(events[0].eventType, "complete");
});

test("an already-completed baseline run is not replayed", () => {
  const engine = new DiffEngine();
  const done = snapshot([completedThread("t1")]);
  assert.deepEqual(engine.processSnapshot(ENV, done), []);
  assert.deepEqual(engine.processSnapshot(ENV, done), []);
});


test("completion dedupe uses latestRunId even when the timestamp changes", () => {
  const engine = new DiffEngine();
  engine.processSnapshot(ENV, snapshot([completedThread("t1")]));

  const sameRunNewTimestamp = snapshot([
    completedThread("t1", {
      latestRunCompletedAt: "2026-01-01T02:00:00.000Z",
      latestVisibleMessage: { role: "assistant", text: "Same run id." },
    }),
  ]);

  assert.deepEqual(engine.processSnapshot(ENV, sameRunNewTimestamp), []);
});

test("latestRunCompletedAt is the completion key when run ids are absent", () => {
  const engine = new DiffEngine();
  engine.processSnapshot(
    ENV,
    snapshot([
      thread("t1", {
        status: "idle",
        latestRunCompletedAt: "2026-01-01T00:00:00.000Z",
      }),
    ]),
  );

  const events = engine.processSnapshot(
    ENV,
    snapshot([
      thread("t1", {
        status: "idle",
        latestRunCompletedAt: "2026-01-01T03:00:00.000Z",
        latestVisibleMessage: { role: "assistant", text: "Timestamp-only run." },
      }),
    ]),
  );

  assert.equal(events.length, 1);
  assert.equal(events[0].eventType, "complete");
});

test("a run observed as queued then completed with the same run id notifies", () => {
  const engine = new DiffEngine();
  engine.processSnapshot(ENV, snapshot([thread("t1")]));
  assert.deepEqual(
    engine.processSnapshot(
      ENV,
      snapshot([thread("t1", { status: "queued", latestRunId: "run-1" })]),
    ),
    [],
  );

  const events = engine.processSnapshot(
    ENV,
    snapshot([
      thread("t1", {
        status: "idle",
        latestRunId: "run-1",
        latestRunCompletedAt: "2026-01-01T00:00:00.000Z",
        latestVisibleMessage: { role: "assistant", text: "Fast run done." },
      }),
    ]),
  );

  assert.equal(events.length, 1);
  assert.equal(events[0].eventType, "complete");
  assert.equal(events[0].body, "Fast run done.");
});

test("a queued run present at baseline can still complete and notify", () => {
  const engine = new DiffEngine();
  assert.deepEqual(
    engine.processSnapshot(
      ENV,
      snapshot([thread("t1", { status: "queued", latestRunId: "run-1" })]),
    ),
    [],
  );

  const events = engine.processSnapshot(
    ENV,
    snapshot([
      thread("t1", {
        status: "idle",
        latestRunId: "run-1",
        latestRunCompletedAt: "2026-01-01T00:00:00.000Z",
      }),
    ]),
  );

  assert.equal(events.length, 1);
  assert.equal(events[0].eventType, "complete");
});

test("queued to completed without a timestamp notifies once", () => {
  const engine = new DiffEngine();
  engine.processSnapshot(
    ENV,
    snapshot([thread("t1", { status: "queued", latestRunId: "run-1" })]),
  );

  const completed = snapshot([
    thread("t1", { status: "completed", latestRunId: "run-1" }),
  ]);
  assert.equal(engine.processSnapshot(ENV, completed).length, 1);
  assert.deepEqual(engine.processSnapshot(ENV, completed), []);
});

test("new errors emit one error event and changed error text emits again", () => {
  const engine = new DiffEngine();
  engine.processSnapshot(
    ENV,
    snapshot([thread("t1", { status: "running", activeRunId: "r1", latestRunId: "r1" })]),
  );

  const failed = snapshot([
    thread("t1", {
      status: "failed",
      activeRunId: null,
      latestRunId: "r1",
      lastError: "Command failed: boom",
    }),
  ]);

  const events = engine.processSnapshot(ENV, failed);
  assert.equal(events.length, 1);
  assert.equal(events[0].eventType, "error");
  assert.ok(events[0].title.startsWith(EVENT_PREFIXES.error));
  assert.ok(events[0].body.includes("Command failed: boom"));

  assert.deepEqual(engine.processSnapshot(ENV, failed), []);

  const changed = snapshot([
    thread("t1", {
      status: "failed",
      activeRunId: null,
      latestRunId: "r1",
      lastError: "Another failure",
    }),
  ]);
  const changedEvents = engine.processSnapshot(ENV, changed);
  assert.equal(changedEvents.length, 1);
  assert.ok(changedEvents[0].body.includes("Another failure"));
});

test("failed status without lastError still emits an error event", () => {
  const engine = new DiffEngine();
  engine.processSnapshot(
    ENV,
    snapshot([thread("t1", { status: "running", activeRunId: "r1", latestRunId: "r1" })]),
  );

  const events = engine.processSnapshot(
    ENV,
    snapshot([thread("t1", { status: "failed", latestRunId: "r1" })]),
  );

  assert.equal(events.length, 1);
  assert.equal(events[0].eventType, "error");
});

test("state round-trips across restarts without re-notifying", () => {
  const engine = new DiffEngine();
  engine.processSnapshot(ENV, snapshot([thread("t1")]));
  const completed = snapshot([completedThread("t1")]);
  assert.equal(engine.processSnapshot(ENV, completed).length, 1);

  const exported = JSON.parse(JSON.stringify(engine.exportState()));
  const restored = new DiffEngine({ state: exported });

  assert.deepEqual(restored.processSnapshot(ENV, completed), []);
  assert.ok(restored.exportState().environments["env-mac"].seededAt);
});

test("new threads created after baseline can notify, and projects provide names", () => {
  const engine = new DiffEngine();
  engine.processSnapshot(ENV, snapshot([]));

  const events = engine.processSnapshot(
    ENV,
    snapshot(
      [
        completedThread("new", {
          projectId: "p1",
          latestVisibleMessage: { role: "assistant", text: "Fresh result" },
        }),
      ],
      [{ id: "p1", workspaceRoot: "/Users/dev/src/My Project" }],
    ),
  );

  assert.equal(events.length, 1);
  assert.equal(events[0].projectName, "My Project");
  assert.equal(events[0].body, "Fresh result");
});

test("helper functions classify requests and identify ignorable ones", () => {
  assert.equal(classifyPendingRuntimeRequest({ kind: "file_change_approval" }).eventType, "approval");
  assert.equal(classifyPendingRuntimeRequest({ kind: "secret" }).eventType, "secret");
  assert.equal(classifyPendingRuntimeRequest({ kind: "question" }).eventType, "input");
  assert.equal(shouldIgnoreRequest({ blocking: false, userOnly: false }), true);
  assert.equal(shouldIgnoreRequest({ blocking: false, userOnly: true }), false);
  assert.equal(shouldIgnoreRequest({ blocking: true }), false);
  assert.equal(normalizeThread({ id: "t", status: undefined }).status, "idle");
  assert.deepEqual(createEmptyState().environments, {});
});

test("legacy/compact thread objects default missing fields without throwing", () => {
  const engine = new DiffEngine();
  engine.processSnapshot(ENV, snapshot([{ id: "t1" }]));

  const events = engine.processSnapshot(
    ENV,
    snapshot([
      {
        id: "t1",
        status: "completed",
        latestRunId: "run-1",
        latestRunCompletedAt: "2026-01-01T00:00:00.000Z",
      },
    ]),
  );

  assert.equal(events.length, 1);
  assert.equal(events[0].eventType, "complete");
  assert.equal(events[0].body, "任务已完成");
});
