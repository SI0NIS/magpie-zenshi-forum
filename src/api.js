import { setTimeout as delay } from "node:timers/promises";

export const ORIGIN = "https://zenshi.cc.cd";
export const API = `${ORIGIN}/v1`;
const MOBILE_API = "https://zenshi-h8pm.go.altare.global/v1";
export const PRIMARY_GATEWAY = "primary";
export const MOBILE_GATEWAY = "china-mobile";
export const TZ = "Asia/Shanghai";
export const SESSION_COOKIE = "zenshi_session";

const META_TIMEOUT = 15_000;
const MODEL_TIMEOUT = 6500;
const MODEL_RETRY_DELAY = 250;
const JSON_LIMIT = 2 * 1024 * 1024;
const USER_AGENT = "magpie-zenshi-forum/0.1.7";
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

export class ZenshiError extends Error {
  constructor(
    message,
    {
      status = 0,
      expired = false,
      captcha = false,
      uncertain = false,
    } = {},
  ) {
    super(message);
    this.name = "ZenshiError";
    this.status = status;
    if (expired) this.signIn = "expired";
    this.captcha = captcha;
    this.uncertain = uncertain;
  }
}

export function modelAPI(gateway = PRIMARY_GATEWAY) {
  if (gateway === PRIMARY_GATEWAY) return API;
  if (gateway === MOBILE_GATEWAY) return MOBILE_API;
  throw new ZenshiError("无效的 Zenshi API 入口，请重新选择主站或官方备用入口");
}

function cancelledModelQuery() {
  return new ZenshiError("Zenshi 模型列表查询已取消");
}

function retryableModelError(error) {
  return (
    error instanceof ZenshiError &&
    !error.captcha &&
    (error.status === 0 ||
      error.status === 408 ||
      (error.status >= 500 &&
        error.status < 600 &&
        error.status !== 501 &&
        error.status !== 505))
  );
}

export const safeError = (error, fallback) =>
  error instanceof ZenshiError ? error.message : fallback;

export const amount = (value) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;

export const cny = (value) =>
  new Intl.NumberFormat("zh-CN", {
    style: "currency",
    currency: "CNY",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);

export function secret(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return /^[\x21-\x7e]{12,8192}$/.test(text) ? text : "";
}

function cookieFromObject(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > 5) return "";
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = cookieFromObject(item, depth + 1);
      if (found) return found;
    }
    return "";
  }
  if (
    String(value.name ?? "").toLowerCase() === SESSION_COOKIE &&
    typeof value.value === "string"
  ) {
    return cookieValue(value.value);
  }
  for (const [name, child] of Object.entries(value)) {
    if (String(name).toLowerCase() === SESSION_COOKIE) {
      if (typeof child === "string") return cookieValue(child);
      const nested = cookieFromObject(child, depth + 1);
      if (nested) return nested;
    }
    if (child && typeof child === "object") {
      const nested = cookieFromObject(child, depth + 1);
      if (nested) return nested;
    } else if (typeof child === "string" && /^[\[{]/u.test(child.trim())) {
      try {
        const nested = cookieFromObject(JSON.parse(child), depth + 1);
        if (nested) return nested;
      } catch {
        /* keep looking for another useful field */
      }
    }
  }
  return "";
}

function cookieValue(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return /^[\x21-\x7e]{16,8192}$/.test(text) && !/\r|\n/.test(text) ? text : "";
}

// Users can paste the browser's Cookie header, only the zenshi_session
// pair, a cookie-export JSON file, or the bare HttpOnly cookie value. Other
// cookies and unrelated browser data are deliberately discarded.
export function browserCookie(value) {
  const raw = typeof value === "string" ? value.trim().slice(0, 32_768) : "";
  if (!raw || /\r|\n/.test(raw)) return "";

  if (raw.startsWith("{") || raw.startsWith("[")) {
    try {
      const token = cookieFromObject(JSON.parse(raw));
      return token ? `${SESSION_COOKIE}=${token}` : "";
    } catch {
      return "";
    }
  }

  const header = raw.replace(/^cookie\s*:\s*/i, "");
  const named = header.match(
    new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}\\s*=\\s*([^;\\s]+)`, "i"),
  );
  if (named?.[1]) {
    const token = cookieValue(named[1]);
    return token ? `${SESSION_COOKIE}=${token}` : "";
  }

  // A full Cookie header with another site's names is not reinterpreted as
  // one bare Zenshi token.
  if (header.includes("=") || header.includes(";")) return "";
  if (/^sk-/i.test(header) || /^bearer\s+/i.test(header)) return "";
  const token = cookieValue(header);
  return token ? `${SESSION_COOKIE}=${token}` : "";
}

export function refreshedCookie(response, fallback) {
  let rows = [];
  try {
    const list = response.headers.getSetCookie?.();
    if (Array.isArray(list)) rows = list;
  } catch {
    /* older fetch implementations expose only the combined header */
  }
  if (!rows.length) {
    const combined = response.headers.get("set-cookie");
    if (combined) rows = [combined];
  }
  for (const row of rows) {
    const match = String(row).match(
      new RegExp(`(?:^|,\\s*)${SESSION_COOKIE}=([^;,\\s]+)`, "i"),
    );
    if (match?.[1] && !/^["']?$/.test(match[1])) {
      const token = cookieValue(match[1]);
      if (token) return `${SESSION_COOKIE}=${token}`;
    }
  }
  return fallback;
}

async function cancelBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    /* response is no longer needed */
  }
}

async function boundedJSON(response, label) {
  let complete = false;
  const reader = response.body?.getReader();
  if (!reader) {
    throw new ZenshiError(`${label}响应没有 JSON 内容`, {
      status: response.status,
    });
  }
  try {
    let bytes = 0;
    let text = "";
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > JSON_LIMIT) throw new Error("too long");
      text += decoder.decode(value, { stream: true });
    }
    const payload = JSON.parse(text + decoder.decode());
    complete = true;
    return payload;
  } catch {
    throw new ZenshiError(`${label}响应不是有效 JSON、内容过大或读取中断`, {
      status: response.status,
    });
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function loginFailure(status, payload) {
  const code = String(payload?.error?.code ?? "").toLowerCase();
  if (code === "invalid_credentials")
    return new ZenshiError("Zenshi 账号或密码错误", { status });
  if (/rate|too_many|limited/.test(code))
    return new ZenshiError("Zenshi 登录尝试过于频繁，请稍后再试", { status });
  if (
    /turnstile|captcha|人机验证/i.test(
      `${payload?.error?.code ?? ""} ${payload?.error?.message ?? ""}`,
    )
  )
    return new ZenshiError(
      "Zenshi 登录需要网页人机验证；请改用浏览器会话登录方式",
      { status, captcha: true },
    );
  return new ZenshiError(`Zenshi 登录失败（HTTP ${status || "未知"}）`, {
    status,
  });
}

export function createAPI(fetchImpl) {
  async function json(
    path,
    {
      label,
      method = "GET",
      body,
      cookie,
      bearer,
      params,
      signal,
      sessionRequest = false,
      timeoutMs = META_TIMEOUT,
    } = {},
  ) {
    const url = new URL(path, ORIGIN);
    if (
      url.origin !== ORIGIN &&
      !(url.href === `${MOBILE_API}/models` && method === "GET" && !cookie)
    )
      throw new ZenshiError("无效的 Zenshi 接口地址");
    for (const [key, value] of Object.entries(params ?? {})) {
      url.searchParams.set(key, String(value));
    }
    const siteRequest = url.pathname.startsWith("/api/");
    const headers = {
      Accept: "application/json",
      "User-Agent": siteRequest ? BROWSER_USER_AGENT : USER_AGENT,
      ...(siteRequest ? { Referer: `${ORIGIN}/forum/api-keys` } : {}),
    };
    if (siteRequest && method !== "GET" && method !== "HEAD")
      headers.Origin = ORIGIN;
    if (cookie) headers.Cookie = cookie;
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    const formBody =
      typeof FormData !== "undefined" && body instanceof FormData;
    if (body !== undefined && !formBody)
      headers["Content-Type"] = "application/json";
    const timeout = AbortSignal.timeout(timeoutMs);
    const mutating = method !== "GET" && method !== "HEAD";
    let response;
    try {
      response = await fetchImpl(url.href, {
        method,
        headers,
        redirect: "manual",
        cache: "no-store",
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        ...(body === undefined
          ? {}
          : { body: formBody ? body : JSON.stringify(body) }),
      });
    } catch {
      if (signal?.aborted) throw new ZenshiError(`${label}已取消`);
      throw new ZenshiError(
        `${label}失败：请求中断、超时或容器无法连接 Zenshi`,
        { uncertain: mutating },
      );
    }
    if (response.status >= 300 && response.status < 400) {
      await cancelBody(response);
      throw new ZenshiError(`${label}失败：Zenshi 返回重定向，未转发凭据`, {
        status: response.status,
      });
    }
    let payload;
    try {
      payload = await boundedJSON(response, label);
    } catch (error) {
      if (response.ok) {
        if (mutating && error instanceof ZenshiError) error.uncertain = true;
        throw error;
      }
    }
    if (!response.ok) {
      if (sessionRequest && response.status === 401) {
        throw new ZenshiError("Zenshi 网页会话已失效，请重新登录", {
          status: 401,
          expired: true,
        });
      }
      if (path === "/api/auth/login")
        throw loginFailure(response.status, payload);
      const captcha = /turnstile|captcha|人机验证/i.test(
        `${payload?.error?.code ?? ""} ${payload?.error?.message ?? ""}`,
      );
      throw new ZenshiError(
        captcha
          ? `${label}需要网页人机验证，请到 Zenshi 网站操作`
          : `${label}失败（HTTP ${response.status}）`,
        { status: response.status, captcha },
      );
    }
    return {
      payload,
      status: response.status,
      refreshed: refreshedCookie(response, cookie),
    };
  }

  const control = (path, label, cookie, signal, params) =>
    json(path, { label, cookie, signal, params, sessionRequest: true });

  return {
    async session(cookie, { signal } = {}) {
      const result = await json("/api/auth/session", {
        label: "Zenshi 网页会话查询",
        cookie,
        signal,
        sessionRequest: true,
      });
      const user = result.payload?.user;
      if (!user || typeof user !== "object") {
        throw new ZenshiError("Zenshi 网页会话已失效，请重新登录", {
          status: 401,
          expired: true,
        });
      }
      return { user, cookie: result.refreshed };
    },

    async login(email, password, { signal } = {}) {
      const result = await json("/api/auth/login", {
        label: "Zenshi 密码登录",
        method: "POST",
        body: { email, password, turnstileToken: "" },
        signal,
      });
      const data = result.payload;
      if (data?.requiresTwoFactor === true) {
        throw new ZenshiError(
          "此 Zenshi 账户启用了二次验证；请改用浏览器会话登录方式",
        );
      }
      if (data?.requiresVerification === true || data?.requiresEmailVerification === true) {
        throw new ZenshiError("此 Zenshi 账户仍需邮箱验证；请先在网页完成验证");
      }
      if (!result.refreshed) {
        throw new ZenshiError("Zenshi 登录未返回新的网页会话 Cookie");
      }
      return { cookie: result.refreshed };
    },

    account: (cookie, signal) =>
      control(
        "/api/forum/platform/account",
        "Zenshi 账户与余额查询",
        cookie,
        signal,
      ),

    usage: (cookie, period, signal) =>
      control("/api/forum/platform/usage", "Zenshi 用量查询", cookie, signal, {
        period,
      }),

    async checkinStatus(cookie, signal) {
      const result = await control(
        "/api/forum/daily-checkin",
        "Zenshi 签到状态查询",
        cookie,
        signal,
      );
      if (result.payload?.error)
        throw new ZenshiError("Zenshi 签到状态查询异常，请到网页核对");
      return result;
    },

    async claim(cookie, { signal } = {}) {
      const result = await json("/api/forum/daily-checkin", {
        label: "Zenshi 签到",
        method: "POST",
        body: {},
        cookie,
        signal,
        sessionRequest: true,
      });
      return result.payload;
    },

    async raffle(cookie, signal) {
      const result = await control(
        "/api/forum/raffle",
        "Zenshi Z币宝箱状态查询",
        cookie,
        signal,
      );
      return { raffle: result.payload, cookie: result.refreshed };
    },

    async drawRaffle(cookie, { signal } = {}) {
      const result = await json("/api/forum/raffle/draw", {
        label: "Zenshi Z币宝箱开启",
        method: "POST",
        body: {},
        cookie,
        signal,
        sessionRequest: true,
        timeoutMs: 30_000,
      });
      return { result: result.payload, cookie: result.refreshed };
    },

    async uploadMedia(
      cookie,
      { bytes, contentType, filename, signal } = {},
    ) {
      const allowed = new Map([
        ["image/jpeg", "jpg"],
        ["image/png", "png"],
        ["image/webp", "webp"],
        ["image/gif", "gif"],
      ]);
      const type = String(contentType ?? "")
        .split(";", 1)[0]
        .trim()
        .toLowerCase();
      const extension = allowed.get(type);
      if (!extension || !ArrayBuffer.isView(bytes) || !bytes.byteLength)
        throw new ZenshiError("AI 资讯配图格式无效，未上传");
      if (bytes.byteLength > 10 * 1024 * 1024)
        throw new ZenshiError("AI 资讯配图超过 10 MB，未上传");
      const safeName =
        typeof filename === "string" &&
        /^[a-zA-Z0-9._-]{1,80}$/.test(filename)
          ? filename
          : `ai-daily.${extension}`;
      const form = new FormData();
      form.append("file", new Blob([bytes], { type }), safeName);
      const result = await json("/api/forum/media", {
        label: "Zenshi 资讯配图上传",
        method: "POST",
        body: form,
        cookie,
        signal,
        sessionRequest: true,
        timeoutMs: 30_000,
      });
      const media = result.payload?.media;
      if (
        !media ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(String(media.id ?? ""))
      )
        throw new ZenshiError("Zenshi 配图上传响应格式不符，未发帖");
      return { media, cookie: result.refreshed };
    },

    async createPost(
      cookie,
      { content, mediaIds = [], board = "feed", signal } = {},
    ) {
      const text = typeof content === "string" ? content.trim() : "";
      if (!text)
        throw new ZenshiError("AI 资讯正文为空，未发帖");
      const visible = [...text].length;
      if (visible < 100)
        throw new ZenshiError("AI 资讯正文少于 100 字符，未发帖");
      if (visible > 1800)
        throw new ZenshiError("AI 资讯正文超过 1800 字符，未发帖");
      if (
        !Array.isArray(mediaIds) ||
        !mediaIds.length ||
        mediaIds.length > 4 ||
        new Set(mediaIds).size !== mediaIds.length ||
        mediaIds.some(
          (id) => !/^[a-zA-Z0-9_-]{1,128}$/u.test(String(id ?? "")),
        )
      )
        throw new ZenshiError("AI 资讯配图数量无效，未发帖");
      if (board !== "feed")
        throw new ZenshiError("AI 资讯仅允许发布到论坛动态区");
      const result = await json("/api/forum/posts", {
        label: "Zenshi AI 资讯发帖",
        method: "POST",
        body: {
          content: text,
          mediaIds,
          board,
          section: "news",
          postType: "news",
          contentFormat: "markdown",
          minTrustLevel: 0,
          helpRequest: undefined,
          location: undefined,
          contentWarning: undefined,
          scheduledAt: undefined,
          poll: undefined,
        },
        cookie,
        signal,
        sessionRequest: true,
        timeoutMs: 30_000,
      });
      const post = result.payload?.post;
      if (
        !post ||
        typeof post !== "object" ||
        !/^[a-zA-Z0-9_-]{1,128}$/u.test(String(post.id ?? "")) ||
        !["APPROVED", "PENDING"].includes(
          String(post.status ?? "").toUpperCase(),
        )
      )
        throw new ZenshiError("Zenshi 发帖响应格式不符，请到论坛核对", {
          uncertain: true,
        });
      return { post, cookie: result.refreshed };
    },

    async forumPost(cookie, id, { signal } = {}) {
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(String(id ?? "")))
        throw new ZenshiError("Zenshi 帖子 ID 无效");
      const result = await control(
        `/api/forum/posts/${id}`,
        "Zenshi 帖子回读",
        cookie,
        signal,
      );
      const post = result.payload?.post;
      if (
        !post ||
        typeof post !== "object" ||
        !/^[a-zA-Z0-9_-]{1,128}$/u.test(String(post.id ?? ""))
      )
        throw new ZenshiError("Zenshi 帖子回读格式不符");
      return { post, cookie: result.refreshed };
    },

    async models(key, { gateway, signal } = {}) {
      const endpoint = `${modelAPI(gateway)}/models`;
      const request = () =>
        json(endpoint, {
          label: "Zenshi 模型列表查询",
          bearer: key,
          signal,
          timeoutMs: MODEL_TIMEOUT,
        });
      if (signal?.aborted) throw cancelledModelQuery();
      let result;
      try {
        try {
          result = await request();
        } catch (error) {
          if (signal?.aborted || !retryableModelError(error)) throw error;
          // Retry the read once on the same documented gateway. A caller
          // that cancelled the Magpie refresh must not start another request.
          await delay(MODEL_RETRY_DELAY, undefined, { signal });
          if (signal?.aborted) throw cancelledModelQuery();
          result = await request();
        }
      } catch (error) {
        if (signal?.aborted) throw cancelledModelQuery();
        if (error?.status === 401 || (error?.status === 403 && !error.captcha))
          throw new ZenshiError(
            `Zenshi 拒绝了所选入口的模型列表请求（HTTP ${error.status}）；请检查 API Key 状态和权限`,
            { status: error.status },
          );
        if (endpoint === `${API}/models` && retryableModelError(error))
          throw new ZenshiError(
            `${error.message}；可重新登录 API Key 账户并选择官方备用入口`,
            { status: error.status },
          );
        throw error;
      }
      if (signal?.aborted) throw cancelledModelQuery();
      const { payload, status } = result;
      if (
        !Array.isArray(payload?.data) ||
        payload.error ||
        payload.success === false
      )
        throw new ZenshiError(
          "Zenshi 模型列表格式不符：未返回 OpenAI 模型清单",
          {
            status,
          },
        );
      const models = new Map();
      for (const item of payload.data) {
        const id =
          typeof item === "string"
            ? item
            : typeof item?.id === "string"
              ? item.id
              : "";
        if (
          !/^[a-zA-Z0-9][a-zA-Z0-9._:/@+\-]{0,199}$/.test(id) ||
          models.has(id)
        )
          continue;
        const name =
          typeof item?.display_name === "string" &&
          /^[\p{L}\p{N} ._:/@+\-()]{1,160}$/u.test(item.display_name.trim())
            ? item.display_name.trim()
            : id;
        models.set(id, name);
      }
      return models;
    },
  };
}

const dayFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function shanghaiDay(ts = Date.now()) {
  const parts = Object.fromEntries(
    dayFormat.formatToParts(ts).map(({ type, value }) => [type, value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function nextShanghaiReset(ts = Date.now()) {
  const day = shanghaiDay(ts);
  return Date.parse(`${day}T00:00:00+08:00`) + 86_400_000;
}

export function usageSummary(payload) {
  const data = payload?.usage ?? payload ?? {};
  const rows = Array.isArray(data.models) ? data.models : [];
  let requests = amount(data.totalRequests ?? data.requests);
  let input = amount(data.totalInputTokens ?? data.inputTokens);
  let output = amount(data.totalOutputTokens ?? data.outputTokens);
  let spend = amount(data.totalSpendCny ?? data.spendCny);

  if (rows.length) {
    const sums = rows.reduce(
      (total, row) => {
        for (const [field, source] of [
          ["requests", "requests"],
          ["input", "inputTokens"],
          ["output", "outputTokens"],
          ["spend", "spendCny"],
        ]) {
          const value = amount(row?.[source]);
          if (value === undefined) continue;
          total[field] += value;
          total.seen[field] = true;
        }
        return total;
      },
      {
        requests: 0,
        input: 0,
        output: 0,
        spend: 0,
        seen: { requests: false, input: false, output: false, spend: false },
      },
    );
    if (requests === undefined && sums.seen.requests) requests = sums.requests;
    if (input === undefined && sums.seen.input) input = sums.input;
    if (output === undefined && sums.seen.output) output = sums.output;
    if (spend === undefined && sums.seen.spend) spend = sums.spend;
  }

  const fields = [];
  if (requests !== undefined)
    fields.push(`${requests.toLocaleString("en-US")} 次`);
  const tokens = (input ?? 0) + (output ?? 0);
  if (input !== undefined || output !== undefined)
    fields.push(`${tokens.toLocaleString("en-US")} tokens`);
  if (spend !== undefined) fields.push(`${cny(spend)}`);
  return { text: fields.join(" · "), requests, input, output, spend };
}

export function activeKeys(keys) {
  if (!Array.isArray(keys)) return [];
  return keys.filter((key) => {
    const status = String(key?.status ?? key?.state ?? "").toLowerCase();
    if (key?.enabled === false) return false;
    if (key?.enabled === true) return true;
    if (!status) return true;
    return !/(disabled|revoked|expired|inactive|deleted|exhausted)/.test(
      status,
    );
  });
}
