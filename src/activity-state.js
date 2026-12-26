import { createHash, randomBytes } from "node:crypto";
import {
  link,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { ZenshiError } from "./api.js";

function accountHash(accountId) {
  if (
    typeof accountId !== "string" ||
    !/^Zenshi-[a-zA-Z0-9_.:-]{1,200}$/u.test(accountId)
  )
    throw new ZenshiError("无法识别 Zenshi 账户，未修改每日任务");
  return createHash("sha256").update(accountId).digest("hex");
}

function assertDay(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(String(day ?? "")))
    throw new ZenshiError("北京时间日期无效，未执行每日任务");
}

function assertKind(kind) {
  if (kind !== "post" && kind !== "draw")
    throw new ZenshiError("每日任务类型无效");
}

async function readJSON(path, missingValue) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return missingValue;
    throw new ZenshiError("无法读取每日任务状态");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw blockedError("每日任务状态文件损坏，已停止自动写入");
  }
}

function blockedError(message) {
  const error = new ZenshiError(message);
  error.blocked = true;
  return error;
}

const PHASES = {
  post: new Set([
    "preparing",
    "uploading",
    "uploaded",
    "prepare_failed",
    "submitting",
    "uncertain",
    "complete",
    "rejected",
  ]),
  draw: new Set(["drawing", "uncertain", "complete", "waiting", "failed"]),
};

function validActivityState(state, day, kind) {
  return (
    state &&
    typeof state === "object" &&
    !Array.isArray(state) &&
    state.version === 1 &&
    state.day === day &&
    state.kind === kind &&
    PHASES[kind].has(state.phase)
  );
}

async function readActivityState(path, day, kind) {
  const state = await readJSON(path, undefined);
  if (state === undefined) return null;
  if (!validActivityState(state, day, kind))
    throw blockedError("每日任务状态格式无效，已停止自动写入");
  return state;
}

async function atomicJSON(path, value, { exclusive = false } = {}) {
  const suffix = `${process.pid}-${Date.now()}-${randomBytes(12).toString("hex")}`;
  const temporary = `${path}.${suffix}.tmp`;
  const contents = `${JSON.stringify(value, null, 2)}\n`;
  let cleanup = true;
  try {
    try {
      await writeFile(temporary, contents, {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
    } catch (error) {
      if (error?.code === "EEXIST") cleanup = false;
      throw error;
    }
    if (!exclusive) {
      await rename(temporary, path);
      cleanup = false;
      return true;
    }
    try {
      await link(temporary, path);
      return true;
    } catch (error) {
      if (error?.code === "EEXIST") return false;
      throw error;
    }
  } finally {
    if (cleanup) await unlink(temporary).catch(() => {});
  }
}

export function createActivityStore(directory) {
  const root =
    typeof directory === "string" && isAbsolute(directory)
      ? join(directory, "zenshi-forum", "daily-activity")
      : undefined;

  function requireRoot() {
    if (!root)
      throw new ZenshiError("Magpie 配置目录不可用，未修改每日任务");
    return root;
  }

  async function ensureRoot() {
    const path = requireRoot();
    await mkdir(path, { recursive: true, mode: 0o700 });
    return path;
  }

  function dayPath(accountId, day, kind, extension = "json") {
    assertDay(day);
    assertKind(kind);
    return join(
      requireRoot(),
      `${accountHash(accountId)}-${day}-${kind}.${extension}`,
    );
  }

  function lastNewsPath(accountId) {
    return join(requireRoot(), `${accountHash(accountId)}.last-news.json`);
  }

  function newsClaimsPath() {
    return join(requireRoot(), "news-claims");
  }

  function enabledPath(accountId) {
    return join(requireRoot(), `${accountHash(accountId)}.enabled`);
  }

  return {
    available() {
      return Boolean(root);
    },

    async isEnabled(accountId) {
      try {
        await stat(enabledPath(accountId));
        return true;
      } catch (error) {
        if (error?.code === "ENOENT") return false;
        throw new ZenshiError("无法读取本账户每日任务状态");
      }
    },

    async setEnabled(accountId, enabled) {
      const path = enabledPath(accountId);
      if (!enabled) {
        try {
          await unlink(path);
        } catch (error) {
          if (error?.code !== "ENOENT")
            throw new ZenshiError("无法关闭本账户每日任务");
        }
        return false;
      }
      await ensureRoot();
      try {
        const file = await open(path, "wx", 0o600);
        try {
          await file.sync();
        } finally {
          await file.close();
        }
      } catch (error) {
        if (error?.code !== "EEXIST")
          throw new ZenshiError("无法开启本账户每日任务");
      }
      return true;
    },

    async begin(accountId, day, kind, initial = {}) {
      await ensureRoot();
      const path = dayPath(accountId, day, kind);
      const now = Date.now();
      const record = {
        createdAt: now,
        updatedAt: now,
        ...initial,
        version: 1,
        day,
        kind,
        phase: initial?.phase ?? (kind === "draw" ? "drawing" : "preparing"),
      };
      if (!validActivityState(record, day, kind))
        throw new ZenshiError("每日任务初始状态无效，未执行");
      try {
        if (await atomicJSON(path, record, { exclusive: true }))
          return { created: true, state: record };
      } catch {
        throw new ZenshiError("无法锁定今日任务，未执行");
      }
      const state = await readActivityState(path, day, kind);
      if (!state) throw blockedError("每日任务状态缺失，已停止自动写入");
      return { created: false, state };
    },

    async read(accountId, day, kind) {
      return readActivityState(dayPath(accountId, day, kind), day, kind);
    },

    async update(accountId, day, kind, patch) {
      const path = dayPath(accountId, day, kind);
      const current = await readActivityState(path, day, kind);
      if (!current)
        throw new ZenshiError("今日任务尚未锁定，未更新状态");
      const next = {
        ...current,
        ...(patch && typeof patch === "object" ? patch : {}),
        updatedAt: Date.now(),
      };
      if (!validActivityState(next, day, kind))
        throw blockedError("每日任务状态格式无效，已停止自动写入");
      try {
        await atomicJSON(path, next);
      } catch {
        throw new ZenshiError("无法保存今日任务状态，已停止后续写入");
      }
      return next;
    },

    async release(accountId, day, kind, phases) {
      const path = dayPath(accountId, day, kind);
      const current = await readActivityState(path, day, kind);
      if (!current) return false;
      const allowed = new Set(Array.isArray(phases) ? phases : []);
      if (!allowed.has(current.phase)) return false;
      try {
        await unlink(path);
        return true;
      } catch (error) {
        if (error?.code === "ENOENT") return false;
        throw new ZenshiError("无法释放今日任务锁");
      }
    },

    async lastNews(accountId) {
      return readJSON(lastNewsPath(accountId), null);
    },

    async setLastNews(accountId, value) {
      await ensureRoot();
      const record = {
        version: 1,
        ...(value && typeof value === "object" ? value : {}),
        updatedAt: Date.now(),
      };
      try {
        await atomicJSON(lastNewsPath(accountId), record);
      } catch {
        throw new ZenshiError("无法保存最近 AI 资讯记录");
      }
      return record;
    },

    async recentNews() {
      const root = requireRoot();
      let names;
      try {
        names = await readdir(root);
      } catch (error) {
        if (error?.code === "ENOENT") return [];
        throw new ZenshiError("无法读取最近 AI 资讯记录");
      }
      const records = [];
      for (const name of names) {
        if (!name.endsWith(".last-news.json")) continue;
        try {
          const record = await readJSON(join(root, name), null);
          if (record && typeof record.url === "string" && record.url)
            records.push(record);
        } catch {
          // A damaged account record must not prevent another account from posting.
        }
      }
      return records;
    },

    async claimNews(day, url) {
      assertDay(day);
      if (typeof url !== "string" || !url)
        throw new ZenshiError("AI 资讯链接无效，未占用今日资讯");
      const directory = newsClaimsPath();
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const identity = createHash("sha256").update(url).digest("hex");
      const path = join(directory, `${day}-${identity}.json`);
      const record = {
        version: 1,
        day,
        url,
        claimedAt: Date.now(),
      };
      try {
        if (await atomicJSON(path, record, { exclusive: true })) return true;
      } catch {
        throw new ZenshiError("无法锁定今日 AI 资讯，未执行发帖");
      }
      const existing = await readJSON(path, null);
      if (
        !existing ||
        typeof existing !== "object" ||
        Array.isArray(existing) ||
        existing.version !== 1 ||
        existing.day !== day ||
        existing.url !== url ||
        typeof existing.claimedAt !== "number" ||
        !Number.isFinite(existing.claimedAt)
      )
        throw blockedError("今日 AI 资讯占用状态损坏，已停止自动写入");
      return false;
    },
  };
}
