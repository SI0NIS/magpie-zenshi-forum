import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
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
import { createProvider } from "../src/provider.js";
import { createMock, NOW, RESET, SECRETS } from "../fixtures/zenshi-mock.js";

const session = `${SESSION_COOKIE}=${SECRETS.rotated}`;
const account = {
  type: "oauth",
  accountId: "Zenshi-5",
  access: session,
  refresh: session,
};

function setup() {
  const { state, fetch } = createMock();
  const seen = new Set();
  let time = NOW;
  const options = {
    fetch,
    now: () => time,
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
  assert.equal(usage.actions.length, 4);
  assert.deepEqual(
    usage.actions.map(({ id }) => id),
    ["week", "month", "key-list", "keys-page"],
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
    2,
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
