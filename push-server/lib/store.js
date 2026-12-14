const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");

const MAX_NOTIFICATIONS = 100;

function createEmptyDatabase() {
  return {
    vapid: null,
    subscriptions: {},
    notifications: [],
  };
}

function normalizeDatabase(value) {
  const source = value && typeof value === "object" ? value : {};
  const database = {
    ...createEmptyDatabase(),
    ...source,
  };

  database.vapid =
    source.vapid && typeof source.vapid === "object" ? source.vapid : null;

  database.subscriptions =
    source.subscriptions &&
    typeof source.subscriptions === "object" &&
    !Array.isArray(source.subscriptions)
      ? source.subscriptions
      : {};

  database.notifications = Array.isArray(source.notifications)
    ? source.notifications.slice(-MAX_NOTIFICATIONS)
    : [];

  return database;
}

class JsonStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = null;
    this.queue = Promise.resolve();
  }

  async init() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });

    let loaded = null;
    try {
      loaded = JSON.parse(await fs.readFile(this.filePath, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }

    this.data = normalizeDatabase(loaded);
    if (!loaded) {
      await this.persist();
    }
    return this.snapshot();
  }

  snapshot() {
    if (!this.data) {
      throw new Error("Store has not been initialized");
    }
    return structuredClone(this.data);
  }

  mutate(change) {
    const operation = this.queue.then(async () => {
      const result = await change(this.data);
      this.data.notifications = this.data.notifications.slice(
        -MAX_NOTIFICATIONS,
      );
      await this.persist();
      return result;
    });

    this.queue = operation.catch(() => {});
    return operation;
  }

  async persist() {
    const temporaryPath = `${this.filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(
      temporaryPath,
      `${JSON.stringify(this.data, null, 2)}\n`,
      { mode: 0o600 },
    );
    await fs.rename(temporaryPath, this.filePath);
  }
}

module.exports = {
  JsonStore,
  MAX_NOTIFICATIONS,
};
