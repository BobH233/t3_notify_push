import { sanitizeTag, truncate } from "./util.mjs";

export const STATE_VERSION = 1;

export const ACTIVE_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
export const SETTLED_STATUSES = new Set(["idle", "completed"]);
export const ERROR_STATUSES = new Set(["failed", "error"]);

export const EVENT_PREFIXES = {
  approval: "🔐 需要审批",
  secret: "🔑 需要输入密钥",
  input: "💬 等待回复",
  complete: "✅ 任务完成",
  error: "❌ 任务出错",
};

const DEFAULT_EVENT_BODIES = {
  approval: "任务需要审批后才能继续",
  secret: "任务需要密钥或认证信息才能继续",
  input: "任务需要你的回复才能继续",
  complete: "任务已完成",
  error: "任务运行失败",
};

const SECRET_KINDS = new Set([
  "secret",
  "secret_request",
  "secret-request",
  "auth_refresh",
  "auth-refresh",
  "credential",
  "credential_request",
  "key",
  "keychain",
]);

const APPROVAL_KINDS = new Set([
  "approval",
  "approval_request",
  "command",
  "command_approval",
  "file_approval",
  "file_change_approval",
  "file_read_approval",
  "file-read",
  "file-change",
  "mcp_approval",
  "mcp-elicitation",
  "mcp_elicitation",
  "permission",
  "permission_request",
  "dynamic_tool_call",
  "tool_call",
  "tool-call",
]);

const MAX_NOTIFIED_IDS = 60;
const MAX_TRACKED_THREADS = 1000;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeErrorText(value) {
  if (typeof value === "string") {
    const text = value.trim();
    return text || null;
  }
  if (isPlainObject(value) && typeof value.message === "string") {
    const text = value.message.trim();
    return text || null;
  }
  return null;
}

function normalizeRequest(value) {
  if (typeof value === "string" && value.trim()) {
    return { id: value.trim(), kind: "", blocking: undefined, userOnly: undefined };
  }
  if (!isPlainObject(value)) return null;

  const id = String(value.id ?? value.requestId ?? "").trim();
  if (!id) return null;

  return {
    ...value,
    id,
    kind: typeof value.kind === "string" ? value.kind : "",
    blocking: typeof value.blocking === "boolean" ? value.blocking : undefined,
    userOnly: typeof value.userOnly === "boolean" ? value.userOnly : undefined,
  };
}

export function normalizeThread(rawThread = {}) {
  const latestVisibleMessage = isPlainObject(rawThread.latestVisibleMessage)
    ? {
        ...rawThread.latestVisibleMessage,
        text:
          typeof rawThread.latestVisibleMessage.text === "string"
            ? rawThread.latestVisibleMessage.text
            : "",
      }
    : null;

  return {
    id: String(rawThread.id ?? rawThread.threadId ?? "").trim(),
    title: typeof rawThread.title === "string" ? rawThread.title : "",
    projectId: rawThread.projectId ?? null,
    status: typeof rawThread.status === "string" && rawThread.status ? rawThread.status : "idle",
    activeRunId: rawThread.activeRunId ?? null,
    latestRunId: rawThread.latestRunId ?? null,
    latestRunCompletedAt: rawThread.latestRunCompletedAt ?? null,
    lastError: normalizeErrorText(rawThread.lastError),
    pendingRuntimeRequest: normalizeRequest(rawThread.pendingRuntimeRequest),
    latestVisibleMessage,
    latestRunQuiet: rawThread.latestRunQuiet === true,
    latestRunBackgroundWake: rawThread.latestRunBackgroundWake === true,
    delegatedFrom: rawThread.delegatedFrom ?? null,
    archivedAt: rawThread.archivedAt ?? null,
  };
}

function normalizeEnvironmentInput(input) {
  if (typeof input === "string") {
    const id = input.trim();
    if (!id) throw new Error("environmentId is required");
    return { id, label: id };
  }

  if (!isPlainObject(input)) throw new Error("environmentId is required");

  const id = String(input.environmentId ?? input.id ?? input.name ?? "").trim();
  if (!id) throw new Error("environmentId is required");

  return {
    id,
    label: String(input.environmentLabel ?? input.label ?? input.name ?? id),
  };
}

function runKeyFromFields(fields) {
  if (fields.latestRunId) return `run:${fields.latestRunId}`;
  if (fields.latestRunCompletedAt) return `completed:${fields.latestRunCompletedAt}`;
  return null;
}

function hashText(text) {
  let hash = 5381;
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash << 5) + hash + text.charCodeAt(index)) | 0;
  }
  return (hash >>> 0).toString(36);
}

function errorKeyFor(text, runKey) {
  return `error:${runKey ?? "no-run"}:${hashText(text)}`;
}

function pushCapped(list, value) {
  if (!Array.isArray(list) || value == null) return;
  const stringValue = String(value);
  const existing = list.indexOf(stringValue);
  if (existing !== -1) list.splice(existing, 1);
  list.push(stringValue);
  if (list.length > MAX_NOTIFIED_IDS) list.splice(0, list.length - MAX_NOTIFIED_IDS);
}

function createThreadState(thread, nowIso) {
  return {
    status: thread.status,
    activeRunId: thread.activeRunId,
    latestRunId: thread.latestRunId,
    latestRunCompletedAt: thread.latestRunCompletedAt,
    lastError: thread.lastError,
    pendingRequestId: thread.pendingRuntimeRequest?.id ?? null,
    lastSeenAt: nowIso,
    notifiedRunKeys: [],
    notifiedRequestIds: [],
    notifiedErrorKeys: [],
    notifiedErrorText: null,
  };
}

function normalizeThreadState(raw) {
  if (!isPlainObject(raw)) return null;

  const lastError = normalizeErrorText(raw.lastError);
  const pendingRequestId = raw.pendingRequestId
    ? String(raw.pendingRequestId)
    : raw.pendingRuntimeRequest?.id
      ? String(raw.pendingRuntimeRequest.id)
      : null;

  return {
    status: typeof raw.status === "string" && raw.status ? raw.status : "idle",
    activeRunId: raw.activeRunId ?? null,
    latestRunId: raw.latestRunId ?? null,
    latestRunCompletedAt: raw.latestRunCompletedAt ?? null,
    lastError,
    pendingRequestId,
    lastSeenAt: typeof raw.lastSeenAt === "string" ? raw.lastSeenAt : null,
    notifiedRunKeys: Array.isArray(raw.notifiedRunKeys)
      ? raw.notifiedRunKeys.map(String).slice(-MAX_NOTIFIED_IDS)
      : [],
    notifiedRequestIds: Array.isArray(raw.notifiedRequestIds)
      ? raw.notifiedRequestIds.map(String).slice(-MAX_NOTIFIED_IDS)
      : [],
    notifiedErrorKeys: Array.isArray(raw.notifiedErrorKeys)
      ? raw.notifiedErrorKeys.map(String).slice(-MAX_NOTIFIED_IDS)
      : [],
    notifiedErrorText: normalizeErrorText(raw.notifiedErrorText),
  };
}

function cloneThreadState(state) {
  return {
    ...state,
    notifiedRunKeys: [...state.notifiedRunKeys],
    notifiedRequestIds: [...state.notifiedRequestIds],
    notifiedErrorKeys: [...state.notifiedErrorKeys],
  };
}

export function createEmptyState() {
  return {
    version: STATE_VERSION,
    updatedAt: new Date().toISOString(),
    environments: {},
  };
}

function normalizeState(rawState) {
  const state = createEmptyState();
  if (!isPlainObject(rawState) || !isPlainObject(rawState.environments)) return state;

  for (const [environmentId, rawEnvironment] of Object.entries(rawState.environments)) {
    if (!isPlainObject(rawEnvironment)) continue;

    const environment = {
      seededAt: typeof rawEnvironment.seededAt === "string" ? rawEnvironment.seededAt : null,
      lastSnapshotAt:
        typeof rawEnvironment.lastSnapshotAt === "string" ? rawEnvironment.lastSnapshotAt : null,
      threads: {},
    };

    if (isPlainObject(rawEnvironment.threads)) {
      for (const [threadId, rawThread] of Object.entries(rawEnvironment.threads)) {
        const threadState = normalizeThreadState(rawThread);
        if (threadState) environment.threads[threadId] = threadState;
      }
    }

    state.environments[environmentId] = environment;
  }

  if (typeof rawState.updatedAt === "string") state.updatedAt = rawState.updatedAt;
  return state;
}

function isActiveThread(thread) {
  return thread.activeRunId != null || ACTIVE_STATUSES.has(thread.status);
}

function isActiveThreadState(threadState) {
  return threadState.activeRunId != null || ACTIVE_STATUSES.has(threadState.status);
}

function lastPathSegment(value) {
  if (typeof value !== "string") return "";
  const parts = value.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : "";
}

function resolveProjectName(thread, projectsById) {
  if (!thread.projectId) return "";
  const project = projectsById.get(String(thread.projectId));
  if (!project) return "";

  return (
    String(project.title ?? project.name ?? project.displayName ?? "").trim() ||
    lastPathSegment(project.workspaceRoot)
  );
}

export function classifyPendingRuntimeRequest(request) {
  const kind = String(request?.kind ?? "")
    .trim()
    .toLowerCase();

  if (
    SECRET_KINDS.has(kind) ||
    kind.includes("secret") ||
    kind.includes("credential") ||
    kind.includes("auth_refresh") ||
    kind.includes("auth-refresh")
  ) {
    return {
      eventType: "secret",
      titlePrefix: EVENT_PREFIXES.secret,
      defaultBody: DEFAULT_EVENT_BODIES.secret,
    };
  }

  if (
    APPROVAL_KINDS.has(kind) ||
    kind.includes("approval") ||
    kind.includes("permission") ||
    kind.includes("mcp_elicitation") ||
    kind.includes("mcp-elicitation")
  ) {
    return {
      eventType: "approval",
      titlePrefix: EVENT_PREFIXES.approval,
      defaultBody: DEFAULT_EVENT_BODIES.approval,
    };
  }

  return {
    eventType: "input",
    titlePrefix: EVENT_PREFIXES.input,
    defaultBody: DEFAULT_EVENT_BODIES.input,
  };
}

export function shouldIgnoreRequest(request) {
  return request?.blocking === false && request?.userOnly !== true;
}

function detectThreadError(thread, previous) {
  const text = thread.lastError;
  const errorStatus = ERROR_STATUSES.has(thread.status);
  const previousText = previous?.lastError ?? null;
  const previousHadErrorStatus = previous ? ERROR_STATUSES.has(previous.status) : false;
  const runKey = runKeyFromFields(thread) ?? "no-run";

  if (text && text !== previousText) {
    return { text, key: errorKeyFor(text, runKey) };
  }

  if (errorStatus && !previousHadErrorStatus) {
    const fallbackText = text || DEFAULT_EVENT_BODIES.error;
    return { text: fallbackText, key: `status:${runKey}` };
  }

  return null;
}

function shouldEmitCompletion(thread, previous, notifySubagents) {
  if (thread.latestRunQuiet || thread.latestRunBackgroundWake) return false;
  if (thread.delegatedFrom != null && notifySubagents !== true) return false;
  if (isActiveThread(thread)) return false;
  if (!SETTLED_STATUSES.has(thread.status)) return false;

  const runKey = runKeyFromFields(thread);
  const previousRunKey = previous ? runKeyFromFields(previous) : null;
  const completedAtPresent = thread.latestRunCompletedAt != null;

  const transitionedFromActive = previous ? isActiveThreadState(previous) : false;

  // A fast run can be observed first as `queued` (latestRunId already set) and
  // only later as completed. Completion evidence appearing is a new event even
  // when the run id did not change.
  const completionEvidenceAppeared =
    previous != null &&
    completedAtPresent &&
    previous.latestRunCompletedAt !== thread.latestRunCompletedAt;
  const settledWithoutTimestamp =
    previous != null &&
    !isActiveThreadState(previous) &&
    !SETTLED_STATUSES.has(previous.status) &&
    thread.status === "completed";
  const advancedToNewRun =
    previous != null && runKey != null && runKey !== previousRunKey;
  const appearedCompleted =
    previous == null && runKey != null && (completedAtPresent || thread.status === "completed");

  return (
    transitionedFromActive ||
    completionEvidenceAppeared ||
    settledWithoutTimestamp ||
    advancedToNewRun ||
    appearedCompleted
  );
}

function completionDedupeKey(thread, previous) {
  const runKey = runKeyFromFields(thread);
  if (runKey) return runKey;
  if (!previous) return null;

  // Old/compact snapshots may omit run ids. A transition still deserves one
  // notification; the previous state makes the key stable across repeated polls.
  return `settled:${previous.status}:${previous.activeRunId ?? ""}`;
}

function buildEvent(environment, thread, projectName, eventType, extra = {}) {
  const titlePrefix = EVENT_PREFIXES[eventType] ?? EVENT_PREFIXES.input;
  const threadTitle =
    truncate(thread.title, 60) || `线程 ${thread.id.slice(0, 8) || "unknown"}`;
  const projectPrefix = projectName ? `[${projectName}] ` : "";

  let body;
  let occurrence = "";

  if (eventType === "complete") {
    const preview = truncate(thread.latestVisibleMessage?.text, 140);
    body = preview || `${projectPrefix}${DEFAULT_EVENT_BODIES.complete}`.trim();
    occurrence = runKeyFromFields(thread) ?? "";
  } else if (eventType === "error") {
    body = truncate(extra.error?.text || thread.lastError || DEFAULT_EVENT_BODIES.error, 300);
    occurrence = extra.error?.key ?? runKeyFromFields(thread) ?? "error";
  } else {
    const request = extra.request;
    const detail = truncate(
      request?.label ??
        request?.reason ??
        request?.title ??
        request?.prompt ??
        request?.question ??
        request?.message,
      140,
    );
    body = `${projectPrefix}${detail || DEFAULT_EVENT_BODIES[eventType]}`;
    occurrence = request?.id ?? "";
  }

  return {
    eventType,
    title: `${titlePrefix} · ${threadTitle}`,
    body,
    environmentId: environment.id,
    environmentLabel: environment.label,
    projectId: thread.projectId == null ? "" : String(thread.projectId),
    projectName: projectName || "",
    threadId: thread.id,
    threadTitle: thread.title,
    runId: thread.latestRunId == null ? null : String(thread.latestRunId),
    requestId: extra.request?.id ?? null,
    tag: sanitizeTag(
      `t3w:${environment.id}:${thread.id}:${eventType}:${occurrence}`,
    ),
  };
}

export class DiffEngine {
  constructor(options = {}) {
    let resolvedOptions = options;
    if (
      isPlainObject(options) &&
      !("state" in options) &&
      !("notifySubagents" in options) &&
      isPlainObject(options.environments)
    ) {
      resolvedOptions = { state: options };
    }

    this.state = normalizeState(resolvedOptions?.state);
    this.notifySubagents = resolvedOptions?.notifySubagents === true;

    if (typeof resolvedOptions?.now === "function") {
      this.now = resolvedOptions.now;
    } else if (resolvedOptions?.now != null) {
      const fixed = resolvedOptions.now;
      this.now = () => new Date(fixed);
    } else {
      this.now = () => new Date();
    }
  }

  setNotifySubagents(value) {
    this.notifySubagents = value === true;
  }

  processSnapshot(environmentInput, snapshot = {}) {
    const environment = normalizeEnvironmentInput(environmentInput);
    const projects = Array.isArray(snapshot?.projects) ? snapshot.projects : [];
    const threads = Array.isArray(snapshot?.threads) ? snapshot.threads : [];

    const projectsById = new Map();
    for (const project of projects) {
      if (!isPlainObject(project)) continue;
      const id = project.id ?? project.projectId;
      if (id != null) projectsById.set(String(id), project);
    }

    const nowIso = this.now().toISOString();

    let environmentState = this.state.environments[environment.id];
    if (!environmentState) {
      environmentState = { seededAt: null, lastSnapshotAt: null, threads: {} };
      this.state.environments[environment.id] = environmentState;
    }
    if (!isPlainObject(environmentState.threads)) environmentState.threads = {};

    const isBaseline = !environmentState.seededAt;
    const events = [];
    const presentThreadIds = new Set();

    for (const rawThread of threads) {
      const thread = normalizeThread(rawThread);
      if (!thread.id) continue;
      presentThreadIds.add(thread.id);

      const previous = environmentState.threads[thread.id] ?? null;

      if (isBaseline) {
        const seeded = createThreadState(thread, nowIso);
        const runKey = runKeyFromFields(thread);
        // Only completed/settled runs are historical. Active or queued runs
        // that later complete must still produce a notification.
        if (runKey && !isActiveThread(thread) && thread.status !== "queued") {
          pushCapped(seeded.notifiedRunKeys, runKey);
        }
        if (thread.pendingRuntimeRequest?.id) {
          pushCapped(seeded.notifiedRequestIds, thread.pendingRuntimeRequest.id);
        }
        if (thread.lastError) {
          pushCapped(seeded.notifiedErrorKeys, errorKeyFor(thread.lastError, runKey));
          seeded.notifiedErrorText = thread.lastError;
        }
        environmentState.threads[thread.id] = seeded;
        continue;
      }

      const result = this.#diffThread(environment, thread, previous, projectsById, nowIso);
      environmentState.threads[thread.id] = result.state;
      events.push(...result.events);
    }

    if (isBaseline) environmentState.seededAt = nowIso;
    environmentState.lastSnapshotAt = nowIso;
    pruneEnvironmentState(environmentState, presentThreadIds);
    this.state.updatedAt = nowIso;

    return events;
  }

  #diffThread(environment, thread, previous, projectsById, nowIso) {
    const projectName = resolveProjectName(thread, projectsById);
    const state = previous
      ? cloneThreadState(previous)
      : createThreadState(thread, nowIso);
    const events = [];

    const request = thread.pendingRuntimeRequest;
    const requestId = request?.id ?? null;
    const previousRequestId = previous?.pendingRequestId ?? null;

    if (
      requestId &&
      requestId !== previousRequestId &&
      !state.notifiedRequestIds.includes(requestId)
    ) {
      if (!shouldIgnoreRequest(request)) {
        pushCapped(state.notifiedRequestIds, requestId);
        events.push(
          buildEvent(
            environment,
            thread,
            projectName,
            classifyPendingRuntimeRequest(request).eventType,
            { request },
          ),
        );
      }
    }

    const error = detectThreadError(thread, previous);
    if (error) {
      const runKey = runKeyFromFields(thread);
      if (runKey) pushCapped(state.notifiedRunKeys, runKey);
      if (!state.notifiedErrorKeys.includes(error.key)) {
        pushCapped(state.notifiedErrorKeys, error.key);
        state.notifiedErrorText = error.text;
        events.push(buildEvent(environment, thread, projectName, "error", { error }));
      }
    } else if (shouldEmitCompletion(thread, previous, this.notifySubagents)) {
      const dedupeKey = completionDedupeKey(thread, previous);
      if (dedupeKey && !state.notifiedRunKeys.includes(dedupeKey)) {
        pushCapped(state.notifiedRunKeys, dedupeKey);
        events.push(buildEvent(environment, thread, projectName, "complete"));
      }
    }

    state.status = thread.status;
    state.activeRunId = thread.activeRunId;
    state.latestRunId = thread.latestRunId;
    state.latestRunCompletedAt = thread.latestRunCompletedAt;
    state.lastError = thread.lastError;
    state.pendingRequestId = requestId;
    state.lastSeenAt = nowIso;

    return { state, events };
  }

  exportState() {
    if (typeof structuredClone === "function") return structuredClone(this.state);
    return JSON.parse(JSON.stringify(this.state));
  }
}

function pruneEnvironmentState(environmentState, presentThreadIds) {
  const entries = Object.entries(environmentState.threads);
  if (entries.length <= MAX_TRACKED_THREADS) return;

  entries.sort((left, right) => {
    const leftTime = Date.parse(left[1].lastSeenAt ?? 0) || 0;
    const rightTime = Date.parse(right[1].lastSeenAt ?? 0) || 0;
    return leftTime - rightTime;
  });

  const excess = entries.length - MAX_TRACKED_THREADS;
  for (const [threadId] of entries.slice(0, excess)) {
    if (!presentThreadIds.has(threadId)) delete environmentState.threads[threadId];
  }
}

export function createDiffEngine(options = {}) {
  return new DiffEngine(options);
}

export default DiffEngine;
