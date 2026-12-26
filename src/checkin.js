import { createHash } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { amount, nextShanghaiReset, safeError, ZenshiError } from "./api.js";

export function createAttemptStore(directory) {
  const root =
    typeof directory === "string" && isAbsolute(directory)
      ? join(directory, "zenshi-forum", "checkin-attempts")
      : undefined;
  return {
    async reserve(account, reset) {
      if (!root) throw new ZenshiError("Magpie 配置目录不可用，未发出签到请求");
      await mkdir(root, { recursive: true, mode: 0o700 });
      const id = createHash("sha256")
        .update(`${account}\n${reset}`)
        .digest("hex");
      try {
        const file = await open(join(root, id + ".attempt"), "wx", 0o600);
        try {
          await file.sync();
        } finally {
          await file.close();
        }
        return true;
      } catch (error) {
        if (error?.code === "EEXIST") return false;
        throw new ZenshiError("无法写入签到防重标记，未发出签到请求");
      }
    },
  };
}

function statusOf(payload) {
  return payload?.checkin && typeof payload.checkin === "object"
    ? payload.checkin
    : payload && typeof payload === "object"
      ? payload
      : null;
}

export function createCheckin(api, attempts, now = Date.now) {
  async function run(auth) {
    const cookie = auth?.refresh ?? auth?.access;
    const until = nextShanghaiReset(now());
    try {
      // A check-in belongs to the linked platform account, not merely to the
      // forum session. Fail closed when that link cannot be confirmed.
      const account = await api.account(cookie);
      if (!account?.payload?.account) {
        return {
          outcome: "failed",
          until,
          message: "尚未确认 Zenshi 平台账户绑定，未发出签到请求",
        };
      }

      const { payload } = await api.checkinStatus(cookie);
      const status = statusOf(payload);
      if (
        !status ||
        typeof status.claimed !== "boolean" ||
        (status.pending !== undefined && typeof status.pending !== "boolean")
      ) {
        return {
          outcome: "failed",
          until,
          message: "Zenshi 签到状态格式不符，未发出签到请求",
        };
      }
      if (status.claimed) return { outcome: "done", until };
      if (payload.linkError || status.errorMessage) {
        return {
          outcome: "failed",
          message: "Zenshi 提示账户关联或签到异常，未提交；请到网页核对",
        };
      }
      if (status.pending === true) {
        return {
          outcome: "failed",
          until,
          message: "Zenshi 签到正在到账；本周期不会重复提交",
        };
      }

      const reward = amount(status.rewardCents);
      if (reward === undefined) {
        return {
          outcome: "failed",
          until,
          message: "Zenshi 未返回签到奖励状态，未发出签到请求",
        };
      }
      if (reward <= 0) {
        return {
          outcome: "inactive",
          until,
          message: "当前 Zenshi 账户未开放每日签到",
        };
      }

      if (!(await attempts.reserve(auth.accountId, until))) {
        return {
          outcome: "failed",
          until,
          message: "当前周期已经尝试过签到，不重发；请到 Zenshi 核对",
        };
      }
    } catch (error) {
      return {
        outcome: error?.captcha ? "captcha" : "failed",
        message: safeError(error, "无法确认签到状态，未发出签到请求"),
      };
    }

    let claim;
    let failure;
    try {
      claim = await api.claim(cookie);
    } catch (error) {
      failure = error;
    }

    // The POST may have committed before its answer was lost. Never repeat
    // it; read the live status once and keep this reset period held either
    // way.
    const after = await api
      .checkinStatus(cookie)
      .then(({ payload }) => statusOf(payload))
      .catch(() => null);
    if (after?.claimed === true) {
      const initial = statusOf(claim);
      const cents =
        amount(initial?.creditCents) ??
        amount(initial?.rewardCents) ??
        amount(claim?.creditCents) ??
        amount(claim?.rewardCents);
      return {
        outcome: "claimed",
        ...(cents === undefined ? {} : { credit: cents / 100 }),
        until,
        message: "Zenshi 已回读确认今日签到",
      };
    }
    if (after?.pending === true) {
      return {
        outcome: "failed",
        until,
        message: "Zenshi 签到已提交并正在到账；本周期不会重发",
      };
    }
    if (failure?.captcha) {
      return {
        outcome: "captcha",
        until,
        message: "请到 Zenshi 网页完成人机验证与签到",
      };
    }
    return {
      outcome: "failed",
      until,
      message: "签到结果未确认，本周期不会重发；请在 Zenshi 网页核对",
    };
  }

  const pending = new Map();
  return function checkin(auth) {
    if (
      auth?.type !== "oauth" ||
      !auth.accountId ||
      !(auth.refresh ?? auth.access)
    ) {
      return Promise.resolve({
        outcome: "inactive",
        message: "仅 API Key 登录不支持签到",
      });
    }
    if (pending.has(auth.accountId)) return pending.get(auth.accountId);
    const task = run(auth).finally(() => pending.delete(auth.accountId));
    pending.set(auth.accountId, task);
    return task;
  };
}
