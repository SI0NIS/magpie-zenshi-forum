import { createHash } from "node:crypto";
import {
  activeKeys,
  amount,
  API,
  browserCookie,
  cny,
  createAPI,
  MOBILE_GATEWAY,
  modelAPI,
  ORIGIN,
  PRIMARY_GATEWAY,
  safeError,
  secret,
  usageSummary,
  ZenshiError,
} from "./api.js";
import { createCheckin } from "./checkin.js";
import { createDailyActivity } from "./forum-activity.js";
import { createNewsService } from "./news.js";

const ID = "zenshi-forum";
const SDK = "@ai-sdk/openai-compatible";
const IMPORT_LIMIT = 100;
const CACHE_TTL = 45_000;
const CACHE_LIMIT = 64;

const ACTIONS = [
  { id: "usage-summary", label: "近 7 天与 30 天用量" },
  { id: "key-list", label: "已登记 API Key 与累计消耗" },
  {
    id: "daily-automation",
    label: "启用本账户每日 AI 任务",
    confirm:
      "开启后，本账户会通过 Magpie 每日签到调度发布一条约 100 字以上的公开 AI 资讯和配图，并开启当日免费点数宝箱机会。不会购买或邀请，也不会让同安装下的其他 Zenshi 账户自动执行。",
  },
  { id: "console-page", label: "打开 Zenshi API 与用量" },
  { id: "keys-page", label: "打开 Zenshi API Key 管理" },
  { id: "login-page", label: "打开 Zenshi 登录页" },
];
const USAGE_ACTIONS = ACTIONS.filter(({ id }) =>
  ["usage-summary", "key-list", "daily-automation", "keys-page"].includes(id),
);
const RECOVERY_ACTIONS = ACTIONS.filter(({ id }) => id === "login-page");
const PAGE_ACTIONS = ACTIONS.filter(({ id }) =>
  ["login-page", "console-page"].includes(id),
);

const SESSION_HELP =
  "推荐在浏览器登录 https://zenshi.cc.cd/login，然后从开发者工具 → Application → Cookies → https://zenshi.cc.cd 复制 HttpOnly 的 zenshi_session。可粘贴完整 Cookie、单个 zenshi_session 值或 Cookie 导出 JSON；插件只保留这一项。";
const SESSION_HELP_EN =
  "Sign in at https://zenshi.cc.cd/login, then copy the HttpOnly zenshi_session cookie from DevTools → Application → Cookies. A full Cookie header, the single value, or a cookie-export JSON is accepted; only that cookie is kept.";

function signInFailed(error) {
  return {
    type: "failed",
    error: safeError(error, "Zenshi 登录未完成，请检查容器网络或重新登录"),
  };
}

function errorResponse(status, message, code, retryAfter) {
  const headers = {};
  if (retryAfter && /^\d{1,8}$/.test(retryAfter))
    headers["Retry-After"] = retryAfter;
  return Response.json(
    { error: { message, type: "zenshi_forum_error", code } },
    { status, headers },
  );
}

function accountRef(user) {
  const id = user?.id;
  if (
    (typeof id === "string" || typeof id === "number") &&
    /^[a-zA-Z0-9_-]{1,64}$/.test(String(id))
  )
    return `Zenshi-${id}`;
  const username = user?.username;
  if (typeof username === "string" && /^[a-zA-Z0-9_.-]{1,40}$/.test(username))
    return `Zenshi-${username}`;
  const opaque =
    typeof user?.email === "string" && user.email
      ? createHash("sha256").update(user.email).digest("hex").slice(0, 12)
      : createHash("sha256")
          .update(JSON.stringify(user ?? {}))
          .digest("hex")
          .slice(0, 12);
  return `Zenshi-${opaque}`;
}

function accountId(auth) {
  return auth?.accountId ?? "Zenshi";
}

function cookieOf(auth) {
  return auth?.refresh ?? auth?.access;
}

function apiKeyOf(auth) {
  return secret(auth?.key);
}

function maskedKeyScore(masked, key) {
  if (typeof masked !== "string" || typeof key !== "string" || !key) return 0;
  const visible = [...masked];
  let prefix = 0;
  while (
    prefix < visible.length &&
    visible[prefix] !== "*" &&
    visible[prefix] !== "•" &&
    visible[prefix] !== "…" &&
    visible[prefix] === key[prefix]
  )
    prefix += 1;
  let suffix = 0;
  while (
    suffix < visible.length - suffix - 1 &&
    visible[visible.length - 1 - suffix] !== "*" &&
    visible[visible.length - 1 - suffix] !== "•" &&
    visible[visible.length - 1 - suffix] !== "…" &&
    visible[visible.length - 1 - suffix] === key[key.length - 1 - suffix]
  )
    suffix += 1;
  return { prefix, suffix, score: prefix + suffix };
}

function keyBelongsToAccount(key, account) {
  const tokens = Array.isArray(account?.tokens)
    ? account.tokens
    : Array.isArray(account?.keys)
      ? account.keys
      : [];
  const ranked = tokens
    .map((token) => ({
      token,
      ...maskedKeyScore(token?.maskedKey, key),
    }))
    .sort((left, right) => right.score - left.score);
  const best = ranked[0];
  const second = ranked[1];
  return (
    best?.score >= 8 &&
    (!second || best.score > second.score) &&
    best.token?.status === "active"
  );
}

async function readChatRequest(input, init) {
  const url = new URL(input instanceof Request ? input.url : input);
  if (
    url.origin !== ORIGIN ||
    url.username ||
    url.password ||
    url.pathname !== "/v1/chat/completions" ||
    (
      init.method ?? (input instanceof Request ? input.method : "POST")
    ).toUpperCase() !== "POST"
  )
    return null;
  const bytes =
    init.body ??
    (input instanceof Request ? await input.clone().text() : undefined);
  const text =
    typeof bytes === "string"
      ? bytes
      : ArrayBuffer.isView(bytes)
        ? new TextDecoder().decode(bytes)
        : undefined;
  if (!text) return null;
  const data = JSON.parse(text);
  if (typeof data?.model !== "string" || !data.model) return null;
  return {
    model: data.model,
    body: text,
    signal:
      init.signal ?? (input instanceof Request ? input.signal : undefined),
  };
}

function createModelCache(api, now) {
  const cache = new Map();
  const fingerprint = (key, gateway) =>
    createHash("sha256")
      .update(`${modelAPI(gateway)}\0${key}`)
      .digest("hex");

  async function load(key, options) {
    try {
      const models = await api.models(key, options);
      return { models, status: models.size ? "ready" : "empty" };
    } catch (error) {
      return {
        models: new Map(),
        status: error instanceof ZenshiError ? `http-${error.status}` : "error",
        error,
      };
    }
  }

  return {
    async get(key, { gateway, signal } = {}) {
      if (signal?.aborted) throw new ZenshiError("Zenshi 查询已取消");
      const id = fingerprint(key, gateway);
      const entry = cache.get(id);
      if (entry?.until > now()) {
        if (entry.value?.error) throw entry.value.error;
        return entry.value;
      }
      if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
      const value = await load(key, { gateway, signal });
      if (signal?.aborted) throw new ZenshiError("Zenshi 查询已取消");
      cache.set(id, {
        value,
        until: now() + (value.status === "ready" ? CACHE_TTL : 5000),
      });
      if (value.error) throw value.error;
      return value;
    },
    reject(key, gateway) {
      cache.delete(fingerprint(key, gateway));
    },
  };
}

function periodLabel(period) {
  return (
    {
      week: "近 7 天",
      month: "近 30 天",
      all: "全部时间",
      today: "今日",
    }[period] ?? period
  );
}

function keyLine(key) {
  const status = String(key?.status ?? key?.state ?? "").toLowerCase();
  const inactive = /(disabled|revoked|expired|inactive|deleted|exhausted)/.test(
    status,
  );
  const used = amount(key?.usedCny);
  return `${key?.name || "未命名"}${inactive ? "（不可用）" : ""}${
    used === undefined ? "" : ` ${cny(used)}`
  }`;
}

// Only the documented gateways are reachable. Fetch and clock injection
// exists for tests and is never driven by request data.
export function createProvider({
  fetch,
  attempts,
  activity,
  news: injectedNews,
  now = Date.now,
}) {
  const api = createAPI(fetch);
  const modelCache = createModelCache(api, now);
  const checkin = createCheckin(api, attempts, now);
  const dailyActivity = createDailyActivity({
    api,
    store: activity,
    news: injectedNews ?? createNewsService({ fetch, now }),
    now,
  });

  async function finishConsoleLogin(cookie, { signal } = {}) {
    const session = await api.session(cookie, { signal });
    // A linked platform account is needed for balance and check-in, but a
    // temporary account endpoint failure must not discard a valid session.
    await api.account(session.cookie, signal).catch((error) => {
      if (error?.signIn === "expired") throw error;
    });
    return {
      type: "success",
      // The Magpie host saves a result containing refresh as OAuth. The
      // opaque HttpOnly session cookie is the only secret kept here.
      refresh: session.cookie,
      access: session.cookie,
      expires: now() + 6 * 3600_000,
      accountId: accountRef(session.user),
    };
  }

  async function consoleLogin(input, { signal } = {}) {
    try {
      const cookie = browserCookie(input?.browserCookie);
      if (!cookie) throw new ZenshiError("缺少有效的 Zenshi 网页会话 Cookie");
      return await finishConsoleLogin(cookie, { signal });
    } catch (error) {
      return signInFailed(error);
    }
  }

  async function passwordLogin(input, { signal } = {}) {
    try {
      const email =
        typeof input?.email === "string"
          ? input.email.trim().slice(0, 254)
          : "";
      const password =
        typeof input?.password === "string" ? input.password.slice(0, 512) : "";
      if (!email || !password) throw new ZenshiError("缺少 Zenshi 邮箱或密码");
      const result = await api.login(email, password, { signal });
      return await finishConsoleLogin(result.cookie, { signal });
    } catch (error) {
      return signInFailed(error);
    }
  }

  async function keyLogin(input, { signal } = {}) {
    try {
      const key = secret(input?.apiKey);
      if (!key) throw new ZenshiError("缺少有效的 Zenshi API Key");
      const gateway = input?.gateway;
      const snapshot = await modelCache.get(key, { gateway, signal });
      if (!snapshot.models.size)
        throw new ZenshiError(
          "这把 Zenshi API Key 在所选入口未列出任何模型；请检查 Key 状态与模型权限",
        );
      return {
        type: "success",
        key,
        ...(gateway === undefined ? {} : { metadata: { gateway } }),
      };
    } catch (error) {
      return signInFailed(error);
    }
  }

  async function keyAndSessionLogin(input, { signal } = {}) {
    try {
      const key = secret(input?.apiKey);
      if (!key) throw new ZenshiError("缺少有效的 Zenshi API Key");
      const cookie = browserCookie(input?.browserCookie);
      if (!cookie) throw new ZenshiError("缺少有效的 Zenshi 网页会话 Cookie");
      const session = await api.session(cookie, { signal });
      const accountResult = await api.account(session.cookie, signal);
      const account = accountResult.payload?.account;
      if (!account) {
        throw new ZenshiError(
          "尚未确认 Zenshi 平台账户绑定；请先在 API Key 工作台连接账户",
        );
      }
      if (!keyBelongsToAccount(key, account)) {
        throw new ZenshiError(
          "API Key 与网页会话不是同一 Zenshi 账户，或该 Key 已不可用；未保存联合登录",
        );
      }
      const gateway = input?.gateway;
      const snapshot = await modelCache.get(key, { gateway, signal });
      if (!snapshot.models.size) {
        throw new ZenshiError(
          "这把 Zenshi API Key 在所选入口未列出任何模型；未保存联合登录",
        );
      }
      return {
        type: "success",
        // Magpie keeps a result with refresh as OAuth and preserves both the
        // key and metadata. One account then carries inference, balance,
        // usage, renewal and daily check-in together.
        refresh: session.cookie,
        access: session.cookie,
        expires: now() + 6 * 3600_000,
        accountId: accountRef(session.user),
        key,
        ...(gateway === undefined ? {} : { metadata: { gateway } }),
      };
    } catch (error) {
      return signInFailed(error);
    }
  }

  async function importSessions(texts, { signal } = {}) {
    const files = (Array.isArray(texts) ? texts : []).filter(
      (text) => typeof text === "string" && text.trim(),
    );
    if (!files.length)
      return { type: "failed", error: "导入文件中未找到 Zenshi 会话" };
    if (files.length > IMPORT_LIMIT) {
      return {
        type: "failed",
        error: `一次最多导入 ${IMPORT_LIMIT} 个文件；本次未登录任何账户`,
      };
    }
    const seen = new Set();
    const cookies = [];
    for (const text of files) {
      const cookie = browserCookie(text);
      if (!cookie || seen.has(cookie)) continue;
      seen.add(cookie);
      cookies.push(cookie);
    }
    if (!cookies.length)
      return { type: "failed", error: "导入文件中未找到有效的 Zenshi 会话" };
    return Promise.all(
      cookies.map((cookie) =>
        consoleLogin({ browserCookie: cookie }, { signal }),
      ),
    );
  }

  async function modelFetch(getAuth, input, init = {}) {
    let request;
    try {
      request = await readChatRequest(input, init);
    } catch {
      /* return a fixed safe error below */
    }
    if (!request) {
      return errorResponse(
        400,
        "Zenshi 仅接收合规的 POST /v1/chat/completions 请求",
        "zenshi_bad_request",
      );
    }
    const auth = await getAuth();
    if (!auth) {
      return errorResponse(401, "尚未登录 Zenshi", "zenshi_not_signed_in");
    }
    const key = apiKeyOf(auth);
    if (!key) {
      return errorResponse(
        401,
        "此 Zenshi 账户未保存 API Key；请使用“API Key + 网页会话”重新登录",
        "zenshi_api_key_required",
      );
    }
    const gateway = auth.metadata?.gateway;
    let listed;
    try {
      listed = await modelCache.get(key, {
        gateway,
        signal: request.signal,
      });
    } catch (error) {
      return errorResponse(
        error?.status === 401 ? 401 : 502,
        error?.status === 401
          ? "Zenshi 拒绝了这把 API Key"
          : "无法读取 Zenshi 模型列表，未发送生成请求",
        "zenshi_models_failed",
      );
    }
    if (!listed.models.has(request.model)) {
      return errorResponse(
        404,
        "这把 Zenshi API Key 未列出当前模型",
        "zenshi_model_not_listed",
      );
    }

    let upstream;
    try {
      // Magpie uses the canonical provider URL when building requests. Only
      // the authenticated account's saved gateway can change the actual host.
      upstream = await fetch(`${modelAPI(gateway)}/chat/completions`, {
        method: "POST",
        headers: {
          Accept: "text/event-stream, application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${key}`,
        },
        body: request.body,
        signal: request.signal,
        redirect: "manual",
      });
    } catch {
      return errorResponse(
        502,
        "Zenshi 模型请求中断或无法连接；插件没有重发",
        "zenshi_connection",
      );
    }

    const contentType = upstream.headers.get("content-type") ?? "";
    if (
      upstream.ok &&
      upstream.body &&
      /^(?:text\/event-stream|application\/(?:[a-z0-9.-]+\+)?json)(?:;|$)/i.test(
        contentType,
      )
    ) {
      return new Response(upstream.body, {
        status: upstream.status,
        headers: { "Content-Type": contentType },
      });
    }

    void upstream.body?.cancel().catch(() => {});
    if (upstream.status === 401) {
      modelCache.reject(key, gateway);
      return errorResponse(
        401,
        "Zenshi 拒绝了所选 API Key；本次请求未重发",
        "zenshi_key_refused",
      );
    }
    if (upstream.status === 429) {
      return errorResponse(
        429,
        "Zenshi 请求限流；插件不会重放本次生成请求",
        "zenshi_rate_limited",
        upstream.headers.get("retry-after"),
      );
    }
    if (upstream.status >= 400 && upstream.status < 600) {
      return errorResponse(
        upstream.status,
        `Zenshi 返回 HTTP ${upstream.status}；插件未重发`,
        "zenshi_upstream",
        upstream.headers.get("retry-after"),
      );
    }
    return errorResponse(
      502,
      "Zenshi 返回重定向或非预期内容；没有转发密钥",
      "zenshi_bad_response",
    );
  }

  async function usage(getAuth, _provider, { signal } = {}) {
    const auth = await getAuth();
    if (auth?.type !== "oauth") {
      return {
        plan: "Zenshi · API Key",
        windows: [
          {
            name: "账户余额与签到",
            display: "需要导入 Zenshi 网页会话",
            aside: true,
          },
          {
            name: "多 Key",
            display: "每把 Key 单独添加为一个 Magpie 账户",
            aside: true,
          },
        ],
        actions: PAGE_ACTIONS,
      };
    }

    const cookie = cookieOf(auth);
    const [accountResult, usageResult] = await Promise.allSettled([
      api.account(cookie, signal),
      api.usage(cookie, "today", signal),
    ]);
    if (
      accountResult.status === "rejected" &&
      accountResult.reason?.signIn === "expired"
    ) {
      return {
        user: accountId(auth),
        error: accountResult.reason.message,
        signIn: "expired",
        actions: RECOVERY_ACTIONS,
      };
    }

    const account =
      accountResult.status === "fulfilled"
        ? accountResult.value.payload?.account
        : undefined;
    const usagePayload =
      usageResult.status === "fulfilled" ? usageResult.value.payload : null;
    const subscription = usagePayload?.subscriptionQuota?.subscription;
    const subscriptionTotal = amount(subscription?.totalCny);
    const subscriptionLeft = amount(subscription?.remainingCny);
    const hasSubscription =
      subscriptionTotal !== undefined && subscriptionTotal > 0;
    const balance = amount(account?.balanceCny);
    const used = amount(account?.usedCny);
    const requestCount = amount(account?.requestCount);
    const today =
      usageResult.status === "fulfilled" ? usageSummary(usagePayload).text : "";
    const registeredKeys = Array.isArray(account?.tokens)
      ? account.tokens
      : Array.isArray(account?.keys)
        ? account.keys
        : undefined;
    const keys = activeKeys(registeredKeys);
    const automationOn = await dailyActivity.enabled(auth);

    const windows = [];
    if (hasSubscription && subscriptionLeft !== undefined) {
      windows.push({
        name: subscription.planTitle || "订阅剩余",
        display: `${cny(subscriptionLeft)} / ${cny(subscriptionTotal)}`,
        aside: true,
      });
    } else {
      windows.push({
        name: "账户余额",
        display: balance === undefined ? "查询失败或未返回余额" : cny(balance),
        aside: true,
      });
    }
    windows.push({
      name: "今日用量",
      display: today || "查询失败或未返回用量",
      aside: true,
    });
    windows.push({
      name: "累计调用",
      display:
        requestCount === undefined
          ? used === undefined
            ? "查询失败或未返回读数"
            : `${cny(used)} 累计消耗`
          : `${requestCount.toLocaleString("en-US")} 次${
              used === undefined ? "" : ` · ${cny(used)}`
            }`,
      aside: true,
    });
    windows.push({
      name: "登记 API Key",
      display: registeredKeys
        ? `${keys.length} 把可用 / ${registeredKeys.length} 把已登记 · 完整 Key 只在创建时显示`
        : "查询失败或未返回 Key",
      aside: true,
    });
    windows.push({
      name: "每日 AI 与宝箱",
      display: automationOn
        ? "本账户已开启 · 还需打开 Magpie 的 Zenshi 每日签到"
        : "本账户未开启 · 可从下方动作启用",
      aside: true,
    });
    const actions = USAGE_ACTIONS.map((action) =>
      action.id === "daily-automation"
        ? {
            ...action,
            label: automationOn
              ? "关闭本账户每日 AI 任务"
              : "启用本账户每日 AI 任务",
            confirm: automationOn
              ? "关闭后，本账户将不再随 Magpie 每日签到自动发帖或开启点数宝箱。"
              : action.confirm,
          }
        : action,
    );

    return {
      plan: hasSubscription
        ? `Zenshi · ${subscription.planTitle || "订阅"}`
        : "Zenshi",
      user: accountId(auth),
      ...(hasSubscription && subscriptionLeft !== undefined
        ? { balance: cny(subscriptionLeft) }
        : balance === undefined
          ? {}
          : { balance: cny(balance) }),
      windows,
      actions,
    };
  }

  async function action(getAuth, _provider, { id, signal } = {}) {
    if (id === "login-page")
      return { url: `${ORIGIN}/login?next=/forum/api-keys` };
    if (id === "console-page" || id === "usage-page")
      return { url: `${ORIGIN}/forum/api-keys` };
    if (id === "keys-page") return { url: `${ORIGIN}/forum/api-keys?tab=keys` };

    const auth = await getAuth();
    if (auth?.type !== "oauth")
      throw new ZenshiError("此查询需要 Zenshi 网页会话");
    const cookie = cookieOf(auth);

    if (id === "usage-summary") {
      const [week, month] = await Promise.all([
        api.usage(cookie, "week", signal),
        api.usage(cookie, "month", signal),
      ]);
      const weekText = usageSummary(week.payload).text || "未返回用量";
      const monthText = usageSummary(month.payload).text || "未返回用量";
      return {
        message: `近 7 天：${weekText}；近 30 天：${monthText}`,
      };
    }

    if (id === "daily-automation") {
      const result = await dailyActivity.toggle(auth);
      return { message: result.message };
    }

    if (id === "week" || id === "month" || id === "all") {
      const result = await api.usage(cookie, id, signal);
      const summary = usageSummary(result.payload).text;
      if (!summary) throw new ZenshiError("Zenshi 未返回该时段用量");
      return { message: `${periodLabel(id)}（Asia/Shanghai）：${summary}` };
    }

    if (id === "key-list") {
      const result = await api.account(cookie, signal);
      const account = result.payload?.account;
      const keys = Array.isArray(account?.tokens)
        ? account.tokens
        : account?.keys;
      if (!Array.isArray(keys) || !keys.length)
        throw new ZenshiError("Zenshi 未返回已登记的 API Key");
      const lines = keys.slice(0, 4).map(keyLine);
      return {
        message:
          `已登记：${lines.join("；")}` +
          (keys.length > 4 ? `；另有 ${keys.length - 4} 把` : ""),
      };
    }

    throw new ZenshiError("未知的 Zenshi 操作");
  }

  return {
    async config(config) {
      config.provider ??= {};
      config.provider[ID] = {
        name: "Zenshi",
        api: API,
        npm: SDK,
        models: {},
      };
    },

    provider: {
      id: ID,
      async models(provider, { auth, signal } = {}) {
        const key = apiKeyOf(auth);
        if (!key) return {};
        const snapshot = await modelCache.get(key, {
          gateway: auth.metadata?.gateway,
          signal,
        });
        if (!snapshot.models.size)
          throw new ZenshiError("这把 Zenshi API Key 未列出可用模型");
        return Object.fromEntries(
          [...snapshot.models.entries()].map(([modelID, name]) => {
            const known = Object.hasOwn(provider?.models ?? {}, modelID)
              ? provider.models[modelID]
              : {};
            return [
              modelID,
              {
                ...known,
                id: modelID,
                name: known.name ?? name,
                api: { id: modelID, url: API, npm: SDK },
              },
            ];
          }),
        );
      },
    },

    auth: {
      provider: ID,
      methods: [
        {
          type: "api",
          label: "Import a signed-in Zenshi browser session",
          labels: { zh: "从已登录的 Zenshi 网页导入" },
          placeholder: "粘贴 Cookie、zenshi_session 值或 Cookie 导出 JSON",
          prompts: [
            {
              type: "password",
              key: "browserCookie",
              message: SESSION_HELP_EN,
              messages: { zh: SESSION_HELP },
              placeholder: "在这里粘贴 Cookie 或 zenshi_session 值",
              validate(value) {
                if (!browserCookie(value))
                  return "未找到有效的 zenshi_session；请复制完整 Cookie、单个值或 Cookie 导出 JSON";
                return null;
              },
            },
          ],
          authorize: consoleLogin,
        },
        {
          type: "api",
          label: "Zenshi email and password",
          labels: { zh: "使用 Zenshi 邮箱与密码" },
          placeholder: "在 Docker 中直接登录 Zenshi",
          prompts: [
            {
              type: "text",
              key: "email",
              message: "Zenshi email",
              messages: { zh: "Zenshi 邮箱" },
              placeholder: "name@example.com",
            },
            {
              type: "password",
              key: "password",
              message: "Zenshi password (hidden)",
              messages: { zh: "Zenshi 密码（隐藏输入）" },
              placeholder: "密码至少 10 位",
            },
          ],
          authorize: passwordLogin,
        },
        {
          type: "api",
          label: "Zenshi API Key only",
          labels: { zh: "仅使用 Zenshi API Key" },
          placeholder: "粘贴 Zenshi API Key",
          prompts: [
            {
              type: "select",
              key: "gateway",
              message: "Zenshi API gateway for this key",
              messages: { zh: "为这把 API Key 选择 Zenshi 接入入口" },
              options: [
                {
                  value: PRIMARY_GATEWAY,
                  label: "Primary · zenshi.cc.cd",
                  labels: { zh: "主站 · zenshi.cc.cd" },
                },
                {
                  value: MOBILE_GATEWAY,
                  label:
                    "Official China Mobile fallback · zenshi-h8pm.go.altare.global",
                  labels: {
                    zh: "官方中国移动备用入口 · zenshi-h8pm.go.altare.global",
                  },
                },
              ],
            },
            {
              type: "password",
              key: "apiKey",
              message: "Paste a Zenshi API Key (hidden)",
              messages: { zh: "粘贴 Zenshi API Key（隐藏输入）" },
              placeholder: "sk-…",
            },
          ],
          authorize: keyLogin,
        },
        {
          type: "api",
          label: "Zenshi API Key and browser session",
          labels: { zh: "API Key + 网页会话（推荐）" },
          placeholder: "一把 Key 同时用于推理、余额、用量和自动签到",
          prompts: [
            {
              type: "password",
              key: "browserCookie",
              message: SESSION_HELP_EN,
              messages: { zh: SESSION_HELP },
              placeholder: "粘贴同一个 Zenshi 账户的 Cookie 或 zenshi_session 值",
              validate(value) {
                if (!browserCookie(value))
                  return "未找到有效的 zenshi_session；请复制完整 Cookie、单个值或 Cookie 导出 JSON";
                return null;
              },
            },
            {
              type: "select",
              key: "gateway",
              message: "Zenshi API gateway for this key",
              messages: { zh: "为这把 API Key 选择 Zenshi 接入入口" },
              options: [
                {
                  value: PRIMARY_GATEWAY,
                  label: "Primary · zenshi.cc.cd",
                  labels: { zh: "主站 · zenshi.cc.cd" },
                },
                {
                  value: MOBILE_GATEWAY,
                  label:
                    "Official China Mobile fallback · zenshi-h8pm.go.altare.global",
                  labels: {
                    zh: "官方中国移动备用入口 · zenshi-h8pm.go.altare.global",
                  },
                },
              ],
            },
            {
              type: "password",
              key: "apiKey",
              message: "Paste the account's Zenshi API Key (hidden)",
              messages: { zh: "粘贴同一 Zenshi 账户的 API Key（隐藏输入）" },
              placeholder: "sk-…",
            },
          ],
          authorize: keyAndSessionLogin,
        },
      ],
      import: importSessions,
      importFrom: "a Zenshi cookie export",
      importFroms: { zh: "包含 zenshi_session 的 Cookie 导出或文本文件" },
      refreshLead: 60 * 60_000,
      async refresh(auth) {
        const cookie = cookieOf(auth);
        const session = await api.session(cookie);
        return {
          refresh: session.cookie,
          access: session.cookie,
          expires: now() + 6 * 3600_000,
        };
      },
      async loader(getAuth) {
        return {
          baseURL: API,
          fetch: (input, init) => modelFetch(getAuth, input, init),
        };
      },
      usage,
      action,
      async checkin(getAuth) {
        const auth = await getAuth();
        const checked = await checkin(auth);
        let daily;
        try {
          daily = await dailyActivity.run(auth);
        } catch (error) {
          daily = {
            outcome: "failed",
            retry: true,
            message: safeError(error, "每日论坛任务执行失败"),
          };
        }
        if (!daily?.message) return checked;
        const message = [
          ...`${checked.message ? `${checked.message}；` : ""}${daily.message}`,
        ]
          .slice(0, 300)
          .join("");
        if (
          daily.retry === true &&
          checked.outcome !== "captcha" &&
          checked.outcome !== "failed"
        ) {
          const { until: _until, ...retryable } = checked;
          return {
            ...retryable,
            outcome: "failed",
            message,
          };
        }
        return { ...checked, message };
      },
    },
  };
}
