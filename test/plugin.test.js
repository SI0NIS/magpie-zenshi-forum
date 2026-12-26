import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { ZenshiForumPlugin } from "../index.js";
import {
  activeKeys,
  API,
  browserCookie,
  nextShanghaiReset,
  ORIGIN,
  SESSION_COOKIE,
  usageSummary,
} from "../src/api.js";
import { createAttemptStore } from "../src/checkin.js";
import { createActivityStore } from "../src/activity-state.js";
import {
  chooseArticle,
  composePost,
  createFallbackImage,
  createNewsService,
  parseFeed,
} from "../src/news.js";
import { createProvider } from "../src/provider.js";
import { createMock, NOW, RESET, SECRETS } from "../fixtures/zenshi-mock.js";

const session = `${SESSION_COOKIE}=${SECRETS.rotated}`;
const account = {
  type: "oauth",
  accountId: "Zenshi-5",
  access: session,
  refresh: session,
};

const TEST_NEWS_CONTENT = [
  "【AI 每日资讯｜12月5日】OpenAI 发布新的智能体开发工具",
  "OpenAI 公布面向开发者的智能体工作流更新，重点改善长任务执行、工具调用和结果核验，并补充部署与安全说明。相关能力将逐步向 API 用户开放，开发者需要关注模型、权限和费用变化。企业团队还需要评估数据边界、调用稳定性、成本上限和部署节奏，并通过小范围验证确认实际效果。",
  "#AI资讯",
].join("\n\n");
const TEST_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lW0JxQAAAABJRU5ErkJggg==",
  "base64",
);

function memoryActivity({ enabled = false } = {}) {
  const enabledAccounts = new Set(enabled ? [account.accountId] : []);
  const states = new Map();
  const lastNews = new Map();
  const newsClaims = new Set();
  const key = (accountId, day, kind) => `${accountId}/${day}/${kind}`;
  return {
    enabledAccounts,
    states,
    lastNews,
    newsClaims,
    available: () => true,
    async isEnabled(accountId) {
      return enabledAccounts.has(accountId);
    },
    async setEnabled(accountId, value) {
      if (value) enabledAccounts.add(accountId);
      else enabledAccounts.delete(accountId);
      return value;
    },
    async begin(accountId, day, kind, initial = {}) {
      const id = key(accountId, day, kind);
      if (states.has(id)) return { created: false, state: structuredClone(states.get(id)) };
      const state = {
        version: 1,
        day,
        kind,
        phase: "preparing",
        ...structuredClone(initial),
      };
      states.set(id, state);
      return { created: true, state: structuredClone(state) };
    },
    async read(accountId, day, kind) {
      const state = states.get(key(accountId, day, kind));
      return state ? structuredClone(state) : null;
    },
    async update(accountId, day, kind, patch) {
      const id = key(accountId, day, kind);
      const state = states.get(id);
      if (!state) throw new Error("missing activity state");
      const next = { ...state, ...structuredClone(patch) };
      for (const [name, value] of Object.entries(next))
        if (value === undefined) delete next[name];
      states.set(id, next);
      return structuredClone(next);
    },
    async release(accountId, day, kind, phases) {
      const id = key(accountId, day, kind);
      const state = states.get(id);
      if (!state || !phases.includes(state.phase)) return false;
      states.delete(id);
      return true;
    },
    async lastNews(accountId) {
      return lastNews.get(accountId) ?? null;
    },
    async setLastNews(accountId, value) {
      lastNews.set(accountId, structuredClone(value));
      return structuredClone(value);
    },
    async recentNews() {
      return [...lastNews.values()].map((value) => structuredClone(value));
    },
    async claimNews(day, url) {
      const claim = `${day}/${url}`;
      if (newsClaims.has(claim)) return false;
      newsClaims.add(claim);
      return true;
    },
  };
}

function fakeNews(content = TEST_NEWS_CONTENT) {
  const calls = [];
  return {
    calls,
    async latest(options = {}) {
      calls.push(options);
      return {
        article: {
          source: "IT之家",
          sourceLabel: "ITHOME",
          title: "OpenAI 发布新的智能体开发工具",
          url: "https://www.ithome.com/0/000/001.htm",
          publishedAt: NOW - 20 * 60_000,
        },
        content,
        image: {
          bytes: TEST_PNG,
          contentType: "image/png",
          filename: "ai-daily-card.png",
          source: "generated-card",
        },
      };
    },
  };
}

function multiArticleNews(articles) {
  const calls = [];
  return {
    calls,
    async latest(options = {}) {
      const excludeUrls = [...(options.excludeUrls ?? [])];
      calls.push({ ...options, excludeUrls });
      const excluded = new Set(excludeUrls);
      const article = articles.find(({ url }) => !excluded.has(url));
      if (!article) throw new Error("synthetic no unused AI article");
      return {
        article: {
          source: "IT之家",
          sourceLabel: "ITHOME",
          ...article,
        },
        content: composePost(article),
        image: {
          bytes: TEST_PNG,
          contentType: "image/png",
          filename: "ai-daily-card.png",
          source: "generated-card",
        },
      };
    },
  };
}

function setup({ activityOn = false, news = fakeNews() } = {}) {
  const { state, fetch } = createMock();
  const seen = new Set();
  let time = NOW;
  const activity = memoryActivity({ enabled: activityOn });
  const options = {
    fetch,
    now: () => time,
    activity,
    news,
    attempts: {
      async reserve(accountId, reset) {
        const id = `${accountId}/${reset}`;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      },
    },
  };
  return {
    state,
    options,
    activity,
    enabledAccounts: activity.enabledAccounts,
    news,
    plugin: createProvider(options),
    advance(ms) {
      time += ms;
    },
  };
}

async function send(
  plugin,
  {
    model = "shared-model",
    stream = false,
    auth = () => account,
    url = `${API}/chat/completions`,
    method = "POST",
    body = JSON.stringify({ model, messages: [], stream }),
    headers = {},
  } = {},
) {
  const loader = await plugin.auth.loader(auth);
  return loader.fetch(url, { method, body, headers });
}

test("production entry exposes the Zenshi OpenAI-compatible provider and four hidden login methods", async () => {
  const plugin = await ZenshiForumPlugin({});
  const config = {};
  await plugin.config(config);
  assert.equal(plugin.auth.provider, "zenshi-forum");
  assert.equal(config.provider["zenshi-forum"].api, `${ORIGIN}/v1`);
  assert.equal(
    config.provider["zenshi-forum"].npm,
    "@ai-sdk/openai-compatible",
  );
  assert.deepEqual(
    plugin.auth.methods.map((method) => method.prompts.at(-1).type),
    ["password", "password", "password", "password"],
  );
  assert.equal(typeof plugin.auth.import, "function");
  assert.match(plugin.auth.importFrom, /cookie/i);
  assert.equal(typeof plugin.auth.checkin, "function");
  assert.equal(typeof plugin.auth.usage, "function");
});

test("browser cookie parsing keeps only zenshi_session, with bounded recursive JSON", () => {
  assert.equal(
    browserCookie(
      `Cookie: ${SESSION_COOKIE}=${SECRETS.rotated}; theme=dark; token=other`,
    ),
    session,
  );
  assert.equal(browserCookie(`${SESSION_COOKIE}=${SECRETS.rotated}`), session);
  assert.equal(browserCookie(SECRETS.rotated), session);
  assert.equal(
    browserCookie(
      JSON.stringify({
        cookies: [
          { name: "theme", value: "dark" },
          { name: SESSION_COOKIE, value: SECRETS.rotated },
        ],
      }),
    ),
    session,
  );
  assert.equal(
    browserCookie(
      JSON.stringify({
        origin: "https://zenshi.cc.cd",
        session: { [SESSION_COOKIE]: SECRETS.rotated },
      }),
    ),
    session,
  );
  assert.equal(browserCookie(`Cookie: theme=dark; token=${SECRETS.other}`), "");
  assert.equal(browserCookie(`Cookie: ${SECRETS.primary}`), "");
  assert.equal(browserCookie(`Bearer ${SECRETS.rotated}`), "");
  assert.equal(
    browserCookie(`${SESSION_COOKIE}=${SECRETS.rotated}\nCookie: injection=1`),
    "",
  );
  let tooDeep = { [SESSION_COOKIE]: SECRETS.rotated };
  for (let i = 0; i < 8; i += 1) tooDeep = { child: tooDeep };
  assert.equal(browserCookie(JSON.stringify(tooDeep)), "");
});

test("password login accepts a new session cookie without relying on an undocumented success field", async () => {
  const { plugin, state } = setup();
  state.intercept = (request) =>
    request.path === "/api/auth/login"
      ? Response.json(
          {},
          {
            headers: {
              "Set-Cookie": `${session}; Path=/; HttpOnly; Secure; SameSite=Lax`,
            },
          },
        )
      : undefined;
  const result = await plugin.auth.methods[1].authorize({
    email: "synthetic@example.test",
    password: "synthetic password",
  });
  assert.equal(result.type, "success");
  assert.equal(result.accountId, "Zenshi-5");
  assert.equal(result.refresh, session);
  assert.equal(result.expires, NOW + 6 * 3_600_000);
  assert.deepEqual(state.loginBody, {
    email: "synthetic@example.test",
    password: "synthetic password",
    turnstileToken: "",
  });
  const loginRequest = state.requests[0];
  assert.equal(loginRequest.headers.get("origin"), ORIGIN);
  assert.equal(loginRequest.headers.get("referer"), `${ORIGIN}/forum/api-keys`);
  assert.match(loginRequest.headers.get("user-agent"), /Mozilla\/5\.0/);
  assert.deepEqual(
    state.requests.slice(1).map(({ path }) => path),
    ["/api/auth/session", "/api/forum/platform/account"],
  );
  assert.ok(
    state.requests
      .slice(1)
      .every((request) => request.headers.get("cookie") === session),
  );
});

test("password login rejects two-factor and email-verification challenges without cookies", async () => {
  const { plugin, state } = setup();
  state.requireTwoFactor = true;
  const twoFactor = await plugin.auth.methods[1].authorize({
    email: "synthetic@example.test",
    password: "synthetic password",
  });
  assert.equal(twoFactor.type, "failed");
  assert.match(twoFactor.error, /二次验证/);
  state.requireTwoFactor = false;
  state.requireEmailVerification = true;
  const verification = await plugin.auth.methods[1].authorize({
    email: "synthetic@example.test",
    password: "synthetic password",
  });
  assert.equal(verification.type, "failed");
  assert.match(verification.error, /邮箱验证/);
  assert.equal(state.requests.length, 2);
});

test("3.0 email verification challenge does not continue to session discovery", async () => {
  const { plugin, state } = setup();
  state.intercept = () => Response.json({ requiresVerification: true });
  const verification = await plugin.auth.methods[1].authorize({
    email: "synthetic@example.test",
    password: "mock-verification-input",
  });
  assert.equal(verification.type, "failed");
  assert.match(verification.error, /邮箱验证/);
  assert.deepEqual(state.requests.map(({ path }) => path), ["/api/auth/login"]);
});

test("link-error check-in status is not followed by a POST claim", async () => {
  const { plugin, state } = setup();
  state.linkError = "synthetic account mismatch";
  const checked = await plugin.auth.checkin(() => account);
  assert.equal(checked.outcome, "failed");
  assert.match(checked.message, /账户关联或签到异常/);
  assert.equal(state.claims, 0);
  assert.equal(
    state.requests.filter(
      ({ path, method }) => path === "/api/forum/daily-checkin" && method === "POST",
    ).length,
    0,
  );
});

test("browser-session login validates the session and account without retaining unrelated cookies", async () => {
  const { plugin, state } = setup();
  const result = await plugin.auth.methods[0].authorize({
    browserCookie: `theme=dark; ${session}; analytics=discard`,
  });
  assert.equal(result.type, "success");
  assert.equal(result.accountId, "Zenshi-5");
  assert.equal(result.refresh, session);
  assert.equal(state.requests[0].headers.get("cookie"), session);
  assert.equal(state.requests[1].headers.get("cookie"), session);
});

test("an expired browser session fails closed without echoing its secret", async () => {
  const { plugin, state } = setup();
  state.sessionValid = false;
  const result = await plugin.auth.methods[0].authorize({
    browserCookie: session,
  });
  assert.equal(result.type, "failed");
  assert.match(result.error, /失效/);
  assert.equal(result.error.includes(SECRETS.rotated), false);
});

test("API Key login verifies /v1/models and keeps account and inference credentials separate", async () => {
  const { plugin, state } = setup();
  const result = await plugin.auth.methods[2].authorize({
    apiKey: SECRETS.primary,
  });
  assert.deepEqual(result, { type: "success", key: SECRETS.primary });
  assert.deepEqual(
    state.requests.map(({ path, method, bearer }) => [path, method, bearer]),
    [["/v1/models", "GET", SECRETS.primary]],
  );
  const invalid = await plugin.auth.methods[2].authorize({
    apiKey: SECRETS.other,
  });
  assert.equal(invalid.type, "failed");
  assert.equal(invalid.error.includes(SECRETS.other), false);
});

test("combined API Key and browser-session login links one account for inference and check-in", async () => {
  const { plugin, state } = setup();
  const result = await plugin.auth.methods[3].authorize({
    gateway: "primary",
    apiKey: SECRETS.primary,
    browserCookie: `theme=discard; ${session}; analytics=discard`,
  });

  assert.deepEqual(result, {
    type: "success",
    refresh: session,
    access: session,
    expires: NOW + 6 * 3_600_000,
    accountId: "Zenshi-5",
    key: SECRETS.primary,
    metadata: {
      gateway: "primary",
    },
  });
  assert.deepEqual(
    state.requests.map(({ path, method, bearer }) => [path, method, bearer]),
    [
      ["/api/auth/session", "GET", undefined],
      ["/api/forum/platform/account", "GET", undefined],
      ["/v1/models", "GET", SECRETS.primary],
    ],
  );
  assert.ok(
    state.requests
      .slice(0, 2)
      .every((request) => request.headers.get("cookie") === session),
  );

  const mismatched = await plugin.auth.methods[3].authorize({
    gateway: "primary",
    apiKey: SECRETS.backup,
    browserCookie: session,
  });
  assert.equal(mismatched.type, "failed");
  assert.match(mismatched.error, /同一 Zenshi 账户/);
  assert.equal(
    state.requests.filter(({ path }) => path === "/v1/models").length,
    1,
  );

  const linkedAuth = () => ({ ...result, type: "oauth" });
  assert.deepEqual(
    Object.keys(await plugin.provider.models({}, { auth: linkedAuth() })).sort(),
    ["primary-model", "shared-model"],
  );
  assert.equal((await send(plugin, { auth: linkedAuth })).status, 200);
  const usage = await plugin.auth.usage(linkedAuth);
  assert.equal(usage.user, "Zenshi-5");
  assert.match(usage.balance, /21\.50/);
  assert.equal(usage.actions.length, 4);
  assert.deepEqual(
    usage.actions.map(({ id }) => id),
    ["usage-summary", "key-list", "daily-automation", "keys-page"],
  );
  const checked = await plugin.auth.checkin(linkedAuth);
  assert.equal(checked.outcome, "claimed");
  assert.equal(checked.credit, 0.41);
  assert.equal(state.claims, 1);
  assert.ok(
    state.requests
      .filter(({ path }) => path === "/api/forum/daily-checkin")
      .every((request) => request.headers.get("cookie") === session),
  );
});

test("usage card combines subscription, today totals, request count and masked Key inventory", async () => {
  const { plugin } = setup();
  const usage = await plugin.auth.usage(() => account);
  assert.equal(usage.plan, "Zenshi · Zenshi Plus");
  assert.match(usage.balance, /21\.50/);
  assert.match(usage.windows[0].display, /21\.50.*30\.00/);
  assert.match(usage.windows[1].display, /9 次.*1,292 tokens.*0\.05/);
  assert.equal(usage.windows[2].display, "42 次 · ¥5.67");
  assert.match(
    usage.windows[3].display,
    /1 把可用 \/ 4 把已登记.*完整 Key 只在创建时显示/,
  );
  assert.match(usage.windows[4].display, /本账户未开启/);
  assert.equal(usage.actions.length, 4);
  assert.deepEqual(
    usage.actions.map(({ id }) => id),
    ["usage-summary", "key-list", "daily-automation", "keys-page"],
  );
});

test("partial account or usage failure never invents a balance and preserves the valid field", async () => {
  const { plugin, state } = setup();
  state.usageStatus = 503;
  const noUsage = await plugin.auth.usage(() => account);
  assert.match(noUsage.balance, /12\.34/);
  assert.match(noUsage.windows[1].display, /查询失败/);
  state.usageStatus = 200;
  state.accountStatus = 503;
  const noAccount = await plugin.auth.usage(() => account);
  assert.match(noAccount.balance, /21\.50/);
  assert.match(noAccount.windows[0].display, /21\.50.*30\.00/);
  assert.match(noAccount.windows[3].display, /查询失败或未返回 Key/);
  assert.match(noAccount.windows[1].display, /9 次/);
});

test("an expired account card offers the browser recovery action", async () => {
  const { plugin, state } = setup();
  state.sessionValid = false;
  const usage = await plugin.auth.usage(() => account);
  assert.equal(usage.signIn, "expired");
  assert.deepEqual(
    usage.actions.map(({ id }) => id),
    ["login-page"],
  );
});

test("API-Key-only accounts show account limitations and cannot check in", async () => {
  const apiAuth = () => ({ type: "api", key: SECRETS.primary });
  const { plugin, state } = setup();
  const usage = await plugin.auth.usage(apiAuth);
  assert.match(usage.windows[0].display, /需要导入 Zenshi 网页会话/);
  assert.equal((await plugin.auth.checkin(apiAuth)).outcome, "inactive");
  assert.equal(state.requests.length, 0);
});

test("card actions report usage and Key consumption without exposing full keys", async () => {
  const { plugin, state } = setup();
  const run = (id) => plugin.auth.action(() => account, null, { id });
  const summaries = await run("usage-summary");
  assert.match(summaries.message, /近 7 天.*9 次/);
  assert.match(summaries.message, /近 30 天.*9 次/);
  assert.match((await run("week")).message, /^近 7 天.*9 次/);
  assert.match((await run("month")).message, /^近 30 天.*9 次/);
  const keys = await run("key-list");
  assert.match(keys.message, /desktop ¥1.23/);
  assert.match(keys.message, /codex（不可用） ¥4.56/);
  assert.equal(keys.message.includes(SECRETS.primary), false);
  assert.deepEqual(await run("console-page"), {
    url: `${ORIGIN}/forum/api-keys`,
  });
  assert.deepEqual(await run("usage-page"), {
    url: `${ORIGIN}/forum/api-keys`,
  });
  assert.deepEqual(await run("keys-page"), {
    url: `${ORIGIN}/forum/api-keys?tab=keys`,
  });
  assert.equal(
    state.requests.filter(({ path }) => path.includes("platform/usage")).length,
    4,
  );
});

test("active Key inventory excludes exhausted, expired and disabled rows", () => {
  assert.deepEqual(
    activeKeys([
      { status: "active" },
      { status: "enabled" },
      { status: "exhausted" },
      { status: "expired" },
      { status: "disabled" },
      { status: "revoked" },
      { status: "active", enabled: false },
    ]),
    [{ status: "active" }, { status: "enabled" }],
  );
});

test("malformed usage rows do not invent zero-valued totals", () => {
  assert.deepEqual(usageSummary({ usage: { models: [{}] } }), {
    text: "",
    requests: undefined,
    input: undefined,
    output: undefined,
    spend: undefined,
  });
});

test("model discovery belongs to one API Key account and is empty for the account-only session", async () => {
  const apiAuth = { type: "api", key: SECRETS.primary };
  const { plugin, state } = setup();
  const models = await plugin.provider.models({}, { auth: apiAuth });
  assert.deepEqual(Object.keys(models), ["shared-model", "primary-model"]);
  assert.equal(models["shared-model"].name, "Shared Model");
  assert.equal(models["shared-model"].api.npm, "@ai-sdk/openai-compatible");
  assert.equal(models["shared-model"].api.url, API);
  assert.deepEqual(await plugin.provider.models({}, { auth: account }), {});
  assert.equal(state.requests.length, 1);
});

test("model discovery retries a transient 502 on the same gateway and returns its Key-scoped list", async () => {
  const { plugin, state } = setup();
  const auth = { type: "api", key: SECRETS.primary };
  state.intercept = (request) => {
    if (state.requests.length === 1 && request.path === "/v1/models") {
      return new Response("temporary gateway error", { status: 502 });
    }
  };
  const models = await plugin.provider.models({}, { auth });
  assert.deepEqual(Object.keys(models), ["shared-model", "primary-model"]);
  assert.deepEqual(
    state.requests.map(({ origin, path, method, bearer }) => [
      origin,
      path,
      method,
      bearer === SECRETS.primary,
    ]),
    [
      [ORIGIN, "/v1/models", "GET", true],
      [ORIGIN, "/v1/models", "GET", true],
    ],
  );
});

test("official backup is opt-in, rejects arbitrary gateways, and keeps catalogs and Chat on their chosen endpoints", async () => {
  const { plugin, state } = setup();
  const method = plugin.auth.methods[2];
  const backup = "https://zenshi-h8pm.go.altare.global";
  const gateway = "china-mobile";
  const auth = { type: "api", key: SECRETS.primary };
  assert.equal(method.prompts[0].type, "select");
  const unknown = await method.authorize({
    apiKey: auth.key,
    gateway: "https://unexpected.invalid",
  });
  assert.equal(unknown.type, "failed");
  assert.equal(state.requests.length, 0);
  state.intercept = (request) => {
    if (request.origin === backup && request.path === "/v1/models") {
      return Response.json({ object: "list", data: [{ id: "mobile-model" }] });
    }
  };
  const main = await plugin.provider.models({}, { auth });
  assert.deepEqual(Object.keys(main), ["shared-model", "primary-model"]);
  const login = await method.authorize({ apiKey: auth.key, gateway });
  assert.equal(login.type, "success", login.error);
  assert.deepEqual(login.metadata, { gateway });
  const backupAuth = { ...auth, metadata: login.metadata };
  const mobile = await plugin.provider.models({}, { auth: backupAuth });
  assert.deepEqual(Object.keys(mobile), ["mobile-model"]);
  const chat = await send(plugin, {
    model: "mobile-model",
    auth: () => backupAuth,
  });
  assert.equal(chat.status, 200);
  await chat.text();
  assert.deepEqual(Object.keys(await plugin.provider.models({}, { auth })), [
    "shared-model",
    "primary-model",
  ]);
  assert.deepEqual(
    state.requests.map(({ origin, path }) => [origin, path]),
    [
      [ORIGIN, "/v1/models"],
      [backup, "/v1/models"],
      [backup, "/v1/chat/completions"],
    ],
  );
  assert.ok(state.requests.every(({ headers }) => !headers.has("cookie")));
});

test("persistent gateway or transport errors stop after two reads and do not cache a successful empty catalog", async () => {
  for (const failure of ["transport", 502]) {
    const { plugin, state, advance } = setup();
    const auth = { type: "api", key: SECRETS.primary };
    state.intercept = () => {
      if (failure === "transport")
        throw new TypeError("synthetic connection failure");
      return new Response(null, { status: failure });
    };
    await assert.rejects(plugin.provider.models({}, { auth }), /备用入口/);
    assert.equal(state.requests.length, 2);
    assert.ok(
      state.requests.every(
        ({ origin, path, method }) =>
          origin === ORIGIN && path === "/v1/models" && method === "GET",
      ),
    );
    await assert.rejects(plugin.provider.models({}, { auth }), /备用入口/);
    assert.equal(state.requests.length, 2);
    advance(5001);
    state.intercept = null;
    const models = await plugin.provider.models({}, { auth });
    assert.deepEqual(Object.keys(models), ["shared-model", "primary-model"]);
    assert.equal(state.requests.length, 3);
  }
});

test("model discovery does not retry 401, 403, 429, redirects or silently consult the public catalog", async () => {
  for (const status of [401, 403, 429, 307]) {
    const { plugin, state } = setup();
    state.intercept = () =>
      new Response(null, {
        status,
        headers: { Location: "https://unexpected.invalid/v1/models" },
      });
    await assert.rejects(
      plugin.provider.models(
        {},
        { auth: { type: "api", key: SECRETS.primary } },
      ),
      (error) =>
        error.status === status && !error.message.includes(SECRETS.primary),
    );
    assert.deepEqual(
      state.requests.map(({ origin, path }) => [origin, path]),
      [[ORIGIN, "/v1/models"]],
    );
  }
});

test("malformed model JSON is not mislabeled as an invalid Key or cached as an empty successful list", async () => {
  const { plugin, state } = setup();
  state.intercept = () => Response.json({ models: [{ name: "public-only" }] });
  await assert.rejects(
    plugin.provider.models({}, { auth: { type: "api", key: SECRETS.primary } }),
    (error) => error.status === 200 && /格式/.test(error.message),
  );
  assert.equal(state.requests.length, 1);
});

test("an aborted model refresh stops without a retry and does not poison the next refresh", async () => {
  const { state, options } = setup();
  const ctl = new AbortController();
  const auth = { type: "api", key: SECRETS.primary };
  let networkSignal;
  const cancellable = createProvider({
    ...options,
    async fetch(input, init) {
      networkSignal = init.signal;
      return options.fetch(input, init);
    },
  });
  state.intercept = () => {
    if (state.requests.length === 1) {
      ctl.abort();
      return new Response(null, { status: 503 });
    }
  };
  await assert.rejects(
    cancellable.provider.models({}, { auth, signal: ctl.signal }),
    /取消/,
  );
  assert.equal(networkSignal.aborted, true);
  assert.equal(state.requests.length, 1);
  assert.deepEqual(
    Object.keys(await cancellable.provider.models({}, { auth })),
    ["shared-model", "primary-model"],
  );
  assert.equal(state.requests.length, 2);
});

test("Chat Completions SSE is passed through without incoming cookies or response cookies", async () => {
  const apiAuth = () => ({ type: "api", key: SECRETS.primary });
  const { plugin, state } = setup();
  const response = await send(plugin, {
    stream: true,
    auth: apiAuth,
    headers: {
      authorization: "Bearer must-not-forward",
      cookie: "must-not-forward",
    },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /event-stream/);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.match(await response.text(), /data: \[DONE\]/);
  const generated = state.requests.filter(
    ({ path }) => path === "/v1/chat/completions",
  );
  assert.equal(generated.length, 1);
  assert.equal(generated[0].bearer, SECRETS.primary);
  assert.equal(generated[0].headers.has("cookie"), false);
  assert.ok(state.requests.every(({ headers }) => !headers.has("cookie")));
});

test("malformed, cross-origin and non-Chat requests never reach the network", async () => {
  const apiAuth = () => ({ type: "api", key: SECRETS.primary });
  const { plugin, state } = setup();
  for (const options of [
    { url: "https://different.invalid/v1/chat/completions" },
    { url: `${ORIGIN}/v1/responses` },
    { method: "GET" },
    { body: "not-json" },
    { body: JSON.stringify({ messages: [] }) },
  ]) {
    const response = await send(plugin, { auth: apiAuth, ...options });
    assert.equal(response.status, 400);
  }
  assert.equal(state.requests.length, 0);
});

test("account-only sessions cannot spend API keys; unlisted models are rejected locally", async () => {
  const { plugin, state } = setup();
  assert.equal((await send(plugin)).status, 401);
  const apiAuth = () => ({ type: "api", key: SECRETS.primary });
  const unlisted = await send(plugin, {
    auth: apiAuth,
    model: "not-in-key-catalog",
  });
  assert.equal(unlisted.status, 404);
  assert.equal(
    state.requests.filter(({ path }) => path === "/v1/chat/completions").length,
    0,
  );
});

test("upstream 401, 429 and redirects are not replayed and do not leak the Key", async () => {
  const apiAuth = () => ({ type: "api", key: SECRETS.primary });
  const { plugin, state } = setup();
  state.chatStatus = 429;
  const limited = await send(plugin, { auth: apiAuth });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "15");
  assert.equal((await limited.text()).includes(SECRETS.primary), false);
  assert.equal(
    state.requests.filter(({ path }) => path === "/v1/chat/completions").length,
    1,
  );
  state.chatStatus = 307;
  const redirected = await send(plugin, { auth: apiAuth });
  assert.equal(redirected.status, 502);
  assert.equal(
    state.requests.filter(({ path }) => path === "/v1/chat/completions").length,
    2,
  );
  state.chatStatus = 401;
  const refused = await send(plugin, { auth: apiAuth });
  assert.equal(refused.status, 401);
  assert.equal((await refused.text()).includes(SECRETS.primary), false);
  assert.equal(
    state.requests.filter(({ path }) => path === "/v1/chat/completions").length,
    3,
  );
});

test("next Shanghai reset crosses midnight with a fixed UTC+8 boundary", () => {
  assert.equal(
    nextShanghaiReset(Date.parse("2026-12-05T00:30:00+08:00")),
    RESET,
  );
  assert.equal(
    nextShanghaiReset(Date.parse("2026-12-05T23:59:59+08:00")),
    RESET,
  );
  assert.equal(
    nextShanghaiReset(Date.parse("2026-12-06T00:00:00+08:00")),
    Date.parse("2026-12-07T00:00:00+08:00"),
  );
});

test("check-in validates status, posts once under concurrency and reads back claimed", async () => {
  const { plugin, state } = setup();
  const result = await Promise.all([
    plugin.auth.checkin(() => account),
    plugin.auth.checkin(() => account),
  ]);
  assert.deepEqual(
    result.map(({ outcome, credit }) => [outcome, credit]),
    [
      ["claimed", 0.41],
      ["claimed", 0.41],
    ],
  );
  assert.deepEqual(
    state.requests
      .filter(({ path }) => path === "/api/forum/daily-checkin")
      .map(({ method }) => method),
    ["GET", "POST", "GET"],
  );
  assert.equal(state.claims, 1);
  assert.equal((await plugin.auth.checkin(() => account)).outcome, "done");
});

test("check-in treats zero reward as inactive and never posts on a captcha", async () => {
  const { plugin, state } = setup();
  state.rewardCents = 0;
  assert.equal((await plugin.auth.checkin(() => account)).outcome, "inactive");
  state.rewardCents = 41;
  state.challenge = true;
  assert.equal((await plugin.auth.checkin(() => account)).outcome, "captcha");
  assert.equal(state.claims, 1);
});

test("lost check-in reply is read back once and never repeated", async () => {
  const { plugin, state } = setup();
  state.claimError = "after-commit";
  assert.equal((await plugin.auth.checkin(() => account)).outcome, "claimed");
  assert.equal((await plugin.auth.checkin(() => account)).outcome, "done");
  assert.equal(state.claims, 1);
});

test("news parsing keeps dated AI items and rejects stale or unrelated high-weight rows", () => {
  const feed = {
    id: "test",
    name: "测试源",
    label: "TEST",
    url: "https://news.example.test/rss.xml",
    weight: 2,
    language: "zh",
  };
  const xml = `<?xml version="1.0"?><rss><channel>
    <item>
      <title>OpenAI 发布新的大模型工具 &amp; 开发者更新</title>
      <link>https://news.example.test/ai</link>
      <description><![CDATA[<p>新的智能体能力将改善长任务执行。</p>]]></description>
      <pubDate>Sat, 05 Dec 2026 00:10:00 +0800</pubDate>
    </item>
    <item>
      <title>没有日期的旧闻</title>
      <link>https://news.example.test/undated</link>
      <description>AI 内容</description>
    </item>
  </channel></rss>`;
  const parsed = parseFeed(xml, feed, NOW);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].title, "OpenAI 发布新的大模型工具 & 开发者更新");
  assert.equal(parsed[0].publishedAt, Date.parse("2026-12-05T00:10:00+08:00"));

  const unrelated = {
    title: "电视新品发布会",
    summary: "电视、音频和普通消费电子设备",
    url: "https://news.example.test/tv",
    publishedAt: NOW - 60_000,
    feedWeight: 100,
  };
  const stale = {
    title: "OpenAI 上周发布模型",
    summary: "人工智能内容",
    url: "https://news.example.test/stale",
    publishedAt: NOW - 96 * 3_600_000,
    feedWeight: 100,
  };
  const current = {
    title: "DeepSeek 发布新的语言模型",
    summary: "该模型面向智能体开发。",
    url: "https://news.example.test/current",
    publishedAt: NOW - 3_600_000,
    feedWeight: 1,
  };
  assert.equal(
    chooseArticle([unrelated, stale, current], NOW).url,
    current.url,
  );
});

test("composed AI news credits the original RSS source and discloses automation", () => {
  const content = composePost({
    title: "OpenAI 发布新的智能体开发工具",
    summary:
      "<p>IT之家 12 月 7 日消息，Arena（ arena.ai ）平台最新一期大模型周榜显示，Gemini 4 Carbon High 登顶。</p><script>alert(1)</script><p>据36氪报道，相关能力将逐步向 API 用户开放，开发者需要关注模型、权限和费用变化。来源：IT之家 原文：https://www.ithome.com/0/000/001.htm 阅读原文</p>",
    source: "IT之家",
    url: "https://www.ithome.com/0/000/001.htm",
    publishedAt: Date.parse("2026-12-05T00:10:00+08:00"),
  });
  assert.ok([...content].length >= 100);
  assert.match(content, /OpenAI 发布新的智能体开发工具/);
  assert.match(content, /Arena（ arena\.ai ）平台/);
  assert.equal(content.split("IT之家").length, 2);
  assert.equal(content.includes("36氪"), false);
  assert.equal(content.includes("消息，"), false);
  assert.match(content, /来源：IT之家\n原文：https:\/\/www\.ithome\.com\/0\/000\/001\.htm\n生成方式：.*RSS.*配图/u);
  assert.equal(/<script|alert\(1\)/u.test(content), false);
  assert.ok((content.match(/[\p{Script=Han}]/gu) ?? []).length >= 100);
});

test("news attribution only accepts known HTTPS sources without Markdown injection", () => {
  const article = { title: "AI [链接](javascript:bad)", publishedAt: NOW };
  for (const url of [
    "http://openai.com/article",
    "https://openai.com.evil.test/article",
    "https://openai.com/article)[link](javascript:bad)",
  ]) assert.throws(() => composePost({ ...article, url }), /来源链接/u);
  const content = composePost({ ...article, url: "https://36kr.com/p/123" });
  assert.match(content, /来源：36氪/u);
  assert.doesNotMatch(content, /\]\(/u);
});

test("an English-only source still gets a Chinese contextual paragraph", () => {
  const content = composePost({
    title: "New agent workflow released for API developers",
    summary:
      "The update improves long-running tool use, verification, deployment controls and safety documentation.",
    source: "OpenAI News",
    url: "https://openai.com/index/agent-workflow",
    publishedAt: Date.parse("2026-12-05T00:10:00+08:00"),
  });
  assert.ok((content.match(/[\p{Script=Han}]/gu) ?? []).length >= 100);
  assert.match(content, /不构成投资、采购或合规建议/);
});

test("generated news card is a full-size PNG and the mock RSS service stays offline", async () => {
  const image = createFallbackImage(NOW, {
    seedText: "https://www.ithome.com/0/000/001.htm",
  });
  const alternateImage = createFallbackImage(NOW, {
    seedText: "https://www.ithome.com/0/000/002.htm",
  });
  assert.equal(image.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(image.readUInt32BE(16), 1200);
  assert.equal(image.readUInt32BE(20), 630);
  assert.equal(image[24], 8);
  assert.equal(image[25], 6);
  assert.notDeepEqual(image, alternateImage);

  const { state, fetch } = createMock();
  const news = createNewsService({ fetch, now: () => NOW });
  const latest = await news.latest();
  assert.equal(latest.article.source, "IT之家");
  assert.match(latest.content, /OpenAI 发布新的智能体开发工具/);
  assert.equal(latest.image.contentType, "image/png");
  assert.equal(
    latest.image.bytes.subarray(0, 8).toString("hex"),
    "89504e470d0a1a0a",
  );
  assert.equal(
    state.requests.every(({ origin }) => origin === "https://www.ithome.com"),
    true,
  );
});

test("daily activity state is account-specific, atomic and stores no session secret", async (t) => {
  const parent = resolve(process.env.ZENSHI_TEST_TMP ?? tmpdir());
  const directory = await mkdtemp(join(parent, "zenshi-activity-test-"));
  t.after(async () => {
    if (
      dirname(resolve(directory)) === parent &&
      basename(directory).startsWith("zenshi-activity-test-")
    )
      await rm(directory, { recursive: true });
  });
  const store = createActivityStore(directory);
  assert.equal(await store.isEnabled(account.accountId), false);
  await store.setEnabled(account.accountId, true);
  assert.equal(await store.isEnabled(account.accountId), true);
  const begun = await store.begin(account.accountId, "2026-12-05", "post", {
    phase: "preparing",
  });
  assert.equal(begun.created, true);
  await store.update(account.accountId, "2026-12-05", "post", {
    phase: "complete",
    postId: "post_1",
  });
  assert.equal(
    (await store.read(account.accountId, "2026-12-05", "post")).phase,
    "complete",
  );
  await store.setLastNews(account.accountId, {
    url: "https://www.ithome.com/0/000/001.htm",
  });
  await store.setLastNews("Zenshi-6", {
    url: "https://www.ithome.com/0/000/002.htm",
  });
  assert.match(
    (await store.lastNews(account.accountId)).url,
    /ithome\.com/u,
  );
  assert.equal((await store.recentNews()).length, 2);
  const concurrentClaims = await Promise.all([
    store.claimNews("2026-12-05", "https://www.ithome.com/0/000/003.htm"),
    store.claimNews("2026-12-05", "https://www.ithome.com/0/000/003.htm"),
  ]);
  assert.equal(concurrentClaims.filter(Boolean).length, 1);
  assert.equal(concurrentClaims.includes(false), true);
  assert.equal(
    await store.claimNews("2026-12-05", "https://www.ithome.com/0/000/003.htm"),
    false,
  );
  const root = join(directory, "zenshi-forum", "daily-activity");
  const entries = await readdir(root, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
  const claimFiles = (
    await readdir(join(root, "news-claims"), { withFileTypes: true })
  )
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
  assert.ok(
    [...files, ...claimFiles].every(
      (name) => !name.includes(account.accountId),
    ),
  );
  const persisted = (
    await Promise.all([
      ...files.map((name) => readFile(join(root, name), "utf8")),
      ...claimFiles.map((name) =>
        readFile(join(root, "news-claims", name), "utf8"),
      ),
    ])
  ).join("\n");
  assert.equal(persisted.includes(SECRETS.rotated), false);
});

test("empty daily journals pause forum writes without hiding a confirmed check-in", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "zenshi-legacy-"));
  context.after(() => rm(directory, { recursive: true }));
  const activity = createActivityStore(directory);
  const { options, state, advance } = setup();
  const plugin = createProvider({ ...options, activity });
  await activity.setEnabled(account.accountId, true);
  const root = join(directory, "zenshi-forum", "daily-activity");
  for (const kind of ["draw", "post"]) {
    await activity.begin(account.accountId, "2026-12-05", kind);
    const name = (await readdir(root)).find((file) => file.endsWith(`-${kind}.json`));
    await writeFile(join(root, name), "");
    const result = await plugin.auth.checkin(() => account);
    assert.equal(result.outcome, kind === "draw" ? "claimed" : "done");
    assert.equal(result.until, RESET);
    assert.match(result.message, /论坛记录损坏/);
    assert.equal(await readFile(join(root, name), "utf8"), "");
  }
  assert.equal(state.claims, 1);
  assert.equal(state.requests.some(({ path }) => /raffle|posts|media/.test(path)), false);
  advance(86_400_000);
  await plugin.auth.checkin(() => account);
  assert.equal(state.posts.length, 1);
  assert.equal(state.raffleDraws.length, 3);
});

test("global raffle traffic does not confirm a lost personal draw", async () => {
  const { plugin, state, advance } = setup({ activityOn: true });
  let attempts = 0;
  state.intercept = ({ path }) => {
    if (path !== "/api/forum/raffle/draw") return;
    attempts += 1;
    state.raffleDraws.push({ id: "another-user" });
    throw new Error("synthetic interruption");
  };
  const result = await plugin.auth.checkin(() => account);
  assert.equal(result.outcome, "claimed");
  assert.match(result.message, /结果未知/);
  advance(3_600_000);
  await plugin.auth.checkin(() => account);
  assert.equal(attempts, 1);
  assert.equal(state.drawsUsed, 0);
});

test("daily forum automation is opt-in per session account", async () => {
  const { plugin, state, news } = setup();
  const checked = await plugin.auth.checkin(() => account);
  assert.equal(checked.outcome, "claimed");
  assert.equal(state.posts.length, 0);
  assert.equal(state.media.length, 0);
  assert.equal(state.raffleDraws.length, 0);
  assert.equal(news.calls.length, 0);
  assert.equal(
    state.requests.filter(({ path }) => path === "/api/forum/raffle").length,
    0,
  );

  const action = await plugin.auth.action(() => account, null, {
    id: "daily-automation",
  });
  assert.match(action.message, /已为本账户开启/);
  assert.equal(state.requests.filter(({ path }) => path.startsWith("/api/forum")).length, 4);
});

test("enabled account posts one sourced AI card and draws every daily free chance", async () => {
  const { plugin, state, news, activity, enabledAccounts } = setup({
    activityOn: true,
  });
  const checked = await plugin.auth.checkin(() => account);
  assert.equal(checked.outcome, "claimed");
  assert.match(checked.message, /签到|每日/);
  assert.equal(state.posts.length, 1);
  assert.equal(state.media.length, 1);
  assert.equal(state.raffleDraws.length, 3);
  assert.equal(enabledAccounts.has(account.accountId), true);
  assert.equal(news.calls.length, 1);
  assert.deepEqual(news.calls[0].excludeUrls, []);

  const posted = state.posts[0];
  assert.equal(posted.board, "feed");
  assert.equal(posted.section, "news");
  assert.equal(posted.postType, "news");
  assert.equal(posted.contentFormat, "markdown");
  assert.equal(posted.minTrustLevel, 0);
  assert.equal(posted.mediaIds.length, 1);
  assert.ok([...posted.content].length >= 100);
  assert.equal(posted.content, TEST_NEWS_CONTENT);
  const mediaRequest = state.requests.find(
    ({ path }) => path === "/api/forum/media",
  );
  assert.equal(mediaRequest.headers.has("content-type"), false);
  assert.equal(mediaRequest.body instanceof FormData, true);
  assert.equal(
    state.requests.some(
      ({ path, headers }) =>
        path === "/api/forum/posts" &&
        headers.get("content-type") === "application/json",
    ),
    true,
  );
  assert.equal(
    (await activity.lastNews(account.accountId)).url,
    "https://www.ithome.com/0/000/001.htm",
  );

  const second = await plugin.auth.checkin(() => account);
  assert.equal(second.outcome, "done");
  assert.equal(state.posts.length, 1);
  assert.equal(state.media.length, 1);
  assert.equal(state.raffleDraws.length, 3);
});

test("concurrent daily runs coalesce to one post and one set of free draws", async () => {
  const { plugin, state } = setup({ activityOn: true });
  const results = await Promise.all([
    plugin.auth.checkin(() => account),
    plugin.auth.checkin(() => account),
  ]);
  assert.deepEqual(
    results.map(({ outcome }) => outcome),
    ["claimed", "claimed"],
  );
  assert.equal(state.posts.length, 1);
  assert.equal(state.media.length, 1);
  assert.equal(state.raffleDraws.length, 3);
});

test("the next Beijing day excludes the previous post and uses a new daily journal", async () => {
  const { plugin, state, news, activity, advance } = setup({ activityOn: true });
  await plugin.auth.checkin(() => account);
  assert.equal(state.posts.length, 1);
  assert.equal(news.calls.length, 1);

  advance(24 * 3_600_000);
  state.claimed = false;
  state.dailyFirstPost = false;
  state.longImagePost = false;
  state.drawsUsed = 0;
  state.raffleDraws.length = 0;
  await plugin.auth.checkin(() => account);

  assert.equal(state.posts.length, 2);
  assert.deepEqual(news.calls[1].excludeUrls, [
    "https://www.ithome.com/0/000/001.htm",
  ]);
  assert.equal(activity.states.has("Zenshi-5/2026-12-06/draw"), true);
});

test("two enabled accounts post different articles and a third does not duplicate either", async (t) => {
  const parent = resolve(process.env.ZENSHI_TEST_TMP ?? tmpdir());
  const directory = await mkdtemp(join(parent, "zenshi-multi-account-test-"));
  t.after(async () => {
    if (
      dirname(resolve(directory)) === parent &&
      basename(directory).startsWith("zenshi-multi-account-test-")
    )
      await rm(directory, { recursive: true });
  });

  const accounts = [
    account,
    { ...account, accountId: "Zenshi-6" },
    { ...account, accountId: "Zenshi-7" },
  ];
  const activity = createActivityStore(directory);
  for (const current of accounts)
    await activity.setEnabled(current.accountId, true);

  const articles = [
    {
      title: "OpenAI 发布新的智能体开发工具",
      summary:
        "OpenAI 公布面向开发者的智能体工作流更新，重点改善长任务执行、工具调用和结果核验。相关能力将逐步向 API 用户开放。",
      url: "https://www.ithome.com/0/000/001.htm",
      publishedAt: NOW - 20 * 60_000,
    },
    {
      title: "开源模型发布新的多模态能力更新",
      summary:
        "开源模型社区发布多模态能力更新，新增图像理解、文档读取和工具调用支持。开发者需要关注许可、显存占用与部署成本。",
      url: "https://www.ithome.com/0/000/002.htm",
      publishedAt: NOW - 10 * 60_000,
    },
  ];
  const news = multiArticleNews(articles);
  const seen = new Set();
  const attempts = {
    async reserve(accountId, reset) {
      const id = `${accountId}/${reset}`;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    },
  };
  const makePlugin = () => {
    const { state, fetch } = createMock();
    return {
      state,
      plugin: createProvider({
        fetch,
        now: () => NOW,
        activity,
        news,
        attempts,
      }),
    };
  };

  const first = makePlugin();
  const second = makePlugin();
  const third = makePlugin();
  assert.equal((await first.plugin.auth.checkin(() => accounts[0])).outcome, "claimed");
  assert.equal((await second.plugin.auth.checkin(() => accounts[1])).outcome, "claimed");
  assert.match(first.state.posts[0].content, /OpenAI 发布新的智能体开发工具/u);
  assert.match(
    second.state.posts[0].content,
    /开源模型发布新的多模态能力更新/u,
  );
  assert.notEqual(first.state.posts[0].content, second.state.posts[0].content);
  for (const [index, post] of [first.state.posts[0], second.state.posts[0]].entries()) {
    assert.ok(post.content.includes(`来源：IT之家\n原文：${articles[index].url}`));
    assert.match(post.content, /生成方式：.*RSS.*配图/u);
  }
  assert.deepEqual(news.calls[0].excludeUrls, []);
  assert.ok(
    news.calls[1].excludeUrls.includes(
      "https://www.ithome.com/0/000/001.htm",
    ),
  );

  const thirdResult = await third.plugin.auth.checkin(() => accounts[2]);
  assert.equal(thirdResult.outcome, "claimed");
  assert.match(thirdResult.message, /未上传|可选 AI 资讯/);
  assert.equal(third.state.posts.length, 0);
  assert.equal(third.state.media.length, 0);
});

test("a post committed before its reply was lost is reconciled without reposting", async () => {
  const { plugin, state } = setup({ activityOn: true });
  state.postError = "after-commit";
  const first = await plugin.auth.checkin(() => account);
  assert.equal(first.outcome, "claimed");
  assert.equal(state.posts.length, 1);
  assert.equal(state.raffleDraws.length, 3);
  await plugin.auth.checkin(() => account);
  assert.equal(state.posts.length, 1);
  assert.equal(state.media.length, 1);
});

test("a chest request lost after commit is read back before remaining chances continue", async () => {
  const { plugin, state } = setup({ activityOn: true });
  state.drawError = "after-commit";
  const first = await plugin.auth.checkin(() => account);
  assert.equal(first.outcome, "claimed");
  assert.equal(first.until, RESET);
  assert.equal(state.raffleDraws.length, 1);

  state.drawError = "";
  const second = await plugin.auth.checkin(() => account);
  assert.match(second.message, /宝箱/);
  assert.equal(state.raffleDraws.length, 3);
  assert.equal(state.posts.length, 1);
});

test("Z币 settlement response without a draw never starts another draw", async () => {
  const { plugin, state } = setup({ activityOn: true });
  state.drawSettlement = true;
  const checked = await plugin.auth.checkin(() => account);
  assert.equal(state.raffleDraws.length, 0);
  assert.equal(
    state.requests.filter(({ path }) => path === "/api/forum/raffle/draw").length,
    1,
  );
  assert.match(checked.message, /仅返回结算信息/);
  assert.equal(checked.outcome, "claimed");
  assert.equal(state.requests.at(-1).path, "/api/forum/raffle");
  await plugin.auth.checkin(() => account);
  assert.equal(state.drawsUsed, 1);
});

test("a pending post is never duplicated and later-approved chances are still drawn", async () => {
  const { plugin, state } = setup({ activityOn: true });
  state.postStatus = "PENDING";
  const first = await plugin.auth.checkin(() => account);
  assert.equal(first.outcome, "claimed");
  assert.equal(state.posts.length, 1);
  assert.equal(state.raffleDraws.length, 1);

  await plugin.auth.checkin(() => account);
  assert.equal(state.posts.length, 1);

  state.posts[0].status = "APPROVED";
  state.dailyFirstPost = true;
  state.longImagePost = true;
  await plugin.auth.checkin(() => account);
  assert.equal(state.posts.length, 1);
  assert.equal(state.raffleDraws.length, 3);
});

test("an unknown check-in result is held across plugin restarts until Beijing midnight", async (t) => {
  const parent = resolve(process.env.ZENSHI_TEST_TMP ?? tmpdir());
  const directory = await mkdtemp(join(parent, "zenshi-checkin-test-"));
  t.after(async () => {
    if (
      dirname(resolve(directory)) === parent &&
      basename(directory).startsWith("zenshi-checkin-test-")
    )
      await rm(directory, { recursive: true });
  });
  const { state, options, advance } = setup();
  state.claimError = "unknown";
  const newPlugin = () =>
    createProvider({ ...options, attempts: createAttemptStore(directory) });
  const first = await newPlugin().auth.checkin(() => account);
  assert.equal(first.outcome, "failed");
  assert.equal(first.until, RESET);
  assert.equal(
    (await newPlugin().auth.checkin(() => account)).outcome,
    "failed",
  );
  assert.equal(state.claims, 1);
  assert.equal(
    (await readdir(join(directory, "zenshi-forum", "checkin-attempts"))).length,
    1,
  );
  advance(24 * 3_600_000);
  delete state.claimError;
  assert.equal(
    (await newPlugin().auth.checkin(() => account)).outcome,
    "claimed",
  );
  assert.equal(state.claims, 2);
});

test("file import deduplicates sessions and enforces the import cap", async () => {
  const { plugin, state } = setup();
  const imported = await plugin.auth.import([
    JSON.stringify({
      cookies: [{ name: SESSION_COOKIE, value: SECRETS.rotated }],
    }),
    session,
  ]);
  assert.equal(imported.length, 1);
  assert.equal(imported[0].type, "success");
  assert.equal(
    state.requests.filter(({ path }) => path === "/api/auth/session").length,
    1,
  );
  const tooMany = await plugin.auth.import(
    Array.from({ length: 101 }, (_, index) => `unused-session-value-${index}`),
  );
  assert.equal(tooMany.type, "failed");
  assert.match(tooMany.error, /100/);
});
