import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { SECRETS } from "../fixtures/zenshi-mock.js";

const [bunPath, hostPath] = process.argv.slice(2);
if (!bunPath || !hostPath) {
  throw new Error(
    "Usage: node scripts/verify-magpie-host.js <Bun executable> <Magpie internal/plugin/host.js>",
  );
}

const parent = resolve(process.env.ZENSHI_TEST_TMP ?? tmpdir());
const directory = await mkdtemp(join(parent, "zenshi-magpie-smoke-"));
const root = resolve(fileURLToPath(new URL("../", import.meta.url)));
const authPath = join(directory, "plugin-auth.json");
const child = spawn(
  resolve(bunPath),
  ["--preload", join(root, "fixtures", "magpie-preload.js"), resolve(hostPath)],
  {
    cwd: directory,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  },
);
const closed = once(child, "close");
child.stderr.resume();
const waiting = new Map();
let id = 0;

createInterface({ input: child.stdout }).on("line", (line) => {
  const message = JSON.parse(line);
  const waiter = waiting.get(message.id);
  if (!waiter) return;
  if (message.event === "head") waiter.head = message;
  else if (message.event === "chunk")
    waiter.chunks.push(Buffer.from(message.data, "base64"));
  else {
    waiting.delete(message.id);
    clearTimeout(waiter.timeout);
    if (message.error) waiter.reject(new Error(message.error.message));
    else
      waiter.resolve(
        waiter.head
          ? {
              head: waiter.head,
              body: Buffer.concat(waiter.chunks).toString(),
            }
          : message.result,
      );
  }
});

function rpc(method, params) {
  return new Promise((resolve, reject) => {
    const requestID = ++id;
    const timeout = setTimeout(() => {
      waiting.delete(requestID);
      reject(new Error(`Magpie host did not answer ${method}`));
    }, 15_000);
    waiting.set(requestID, {
      resolve,
      reject,
      timeout,
      chunks: [],
    });
    child.stdin.write(JSON.stringify({ id: requestID, method, params }) + "\n");
  });
}

try {
  const provider = "zenshi-forum";
  const session = `zenshi_session=${SECRETS.rotated}`;
  const init = await rpc("init", {
    authPath,
    directory,
    plugins: [{ spec: root, target: root }],
    listMillis: 5000,
  });
  assert.ok(!init.plugins[0].error, init.plugins[0].error);
  const [before] = await rpc("providers", {});
  assert.equal(before.id, provider);
  assert.equal(before.checkin, true);
  assert.equal(before.usage, true);
  assert.equal(before.actions, true);
  assert.equal(before.importable, true);
  assert.deepEqual(
    before.methods.map(({ keyAsked }) => keyAsked),
    [true, true, true, true],
  );
  const { prompt } = await rpc("prompt", {
    provider,
    method: 0,
    inputs: {},
  });
  assert.equal(prompt.type, "password");
  assert.match(prompt.placeholder, /Cookie/u);
  const { prompt: gatewayPrompt } = await rpc("prompt", {
    provider,
    method: 2,
    inputs: {},
  });
  assert.equal(gatewayPrompt.type, "select");
  assert.deepEqual(
    gatewayPrompt.options.map(({ value }) => value),
    ["primary", "china-mobile"],
  );
  const { prompt: combinedPrompt } = await rpc("prompt", {
    provider,
    method: 3,
    inputs: {},
  });
  assert.equal(combinedPrompt.type, "password");
  assert.match(combinedPrompt.placeholder, /Cookie/u);

  const login = await rpc("apiKey", {
    provider,
    method: 0,
    inputs: {
      browserCookie: `theme=discard; ${session}; analytics=discard`,
    },
    account: "new",
  });
  assert.equal(login.ok, true, login.error);
  const oauthAccount = login.account;
  const persisted = JSON.parse(await readFile(authPath, "utf8"));
  assert.equal(persisted[oauthAccount].type, "oauth");
  assert.equal(persisted[oauthAccount].refresh, session);
  assert.equal(persisted[oauthAccount].access, session);

  const accountUsage = await rpc("usage", {
    provider,
    account: oauthAccount,
  });
  assert.match(accountUsage.balance, /21\.50/);
  assert.equal(accountUsage.actions.length, 4);
  assert.match(accountUsage.windows[3].display, /1 把可用 \/ 4 把已登记/);
  assert.match(accountUsage.windows[4].display, /本账户未开启/);
  const summary = await rpc("action", {
    provider,
    account: oauthAccount,
    id: "usage-summary",
  });
  assert.match(summary.message, /近 7 天.*9 次/);
  assert.match(summary.message, /近 30 天.*9 次/);
  const keysPage = await rpc("action", {
    provider,
    account: oauthAccount,
    id: "keys-page",
  });
  assert.equal(keysPage.url, "https://zenshi.cc.cd/forum/api-keys?tab=keys");

  const apiAccounts = [];
  for (const [key, gateway] of [
    [SECRETS.primary],
    [SECRETS.backup, "china-mobile"],
  ]) {
    const extra = await rpc("apiKey", {
      provider,
      method: 2,
      inputs: { apiKey: key, ...(gateway ? { gateway } : {}) },
      account: "new",
    });
    assert.equal(extra.ok, true, extra.error);
    apiAccounts.push(extra.account);
  }

  const combined = await rpc("apiKey", {
    provider,
    method: 3,
    inputs: {
      browserCookie: `theme=discard; ${session}; analytics=discard`,
      gateway: "primary",
      apiKey: SECRETS.primary,
    },
    account: "new",
  });
  assert.equal(combined.ok, true, combined.error);
  const combinedAccount = combined.account;
  assert.equal(
    combinedAccount,
    oauthAccount,
    "the same Zenshi account ID must reuse the existing browser-session account",
  );
  const combinedStored = JSON.parse(await readFile(authPath, "utf8"));
  assert.equal(combinedStored[combinedAccount].type, "oauth");
  assert.equal(combinedStored[combinedAccount].refresh, session);
  assert.equal(combinedStored[combinedAccount].access, session);
  assert.equal(combinedStored[combinedAccount].key, SECRETS.primary);
  assert.deepEqual(combinedStored[combinedAccount].metadata, {
    gateway: "primary",
  });

  const [listed] = await rpc("providers", {});
  assert.deepEqual(listed.models.map(({ id }) => id).sort(), [
    "backup-model",
    "primary-model",
    "shared-model",
  ]);
  assert.ok(
    listed.models.every(({ npm }) => npm === "@ai-sdk/openai-compatible"),
  );
  assert.deepEqual(
    listed.accounts.find(({ key }) => key === apiAccounts[1]).models.sort(),
    ["backup-model", "shared-model"],
  );
  assert.deepEqual(
    listed.accounts.find(({ key }) => key === combinedAccount).models.sort(),
    ["primary-model", "shared-model"],
  );

  for (const [account, model] of [
    [apiAccounts[0], "shared-model"],
    [apiAccounts[1], "backup-model"],
    [combinedAccount, "shared-model"],
  ]) {
    const streamed = await rpc("fetch", {
      provider,
      account,
      model,
      npm: "@ai-sdk/openai-compatible",
      url: "https://zenshi.cc.cd/v1/chat/completions",
      method: "POST",
      headers: { cookie: "never-forward-this" },
      body: Buffer.from(
        JSON.stringify({
          model,
          messages: [{ role: "user", content: "synthetic" }],
          stream: true,
        }),
      ).toString("base64"),
    });
    assert.equal(streamed.head.status, 200);
    assert.match(streamed.head.headers["content-type"], /event-stream/);
    assert.match(streamed.body, /\[DONE\]/);
  }

  const combinedUsage = await rpc("usage", {
    provider,
    account: combinedAccount,
  });
  assert.match(combinedUsage.balance, /21\.50/);
  assert.equal(combinedUsage.actions.length, 4);
  assert.match(combinedUsage.windows[4].display, /本账户未开启/);

  const enabledDaily = await rpc("action", {
    provider,
    account: combinedAccount,
    id: "daily-automation",
  });
  assert.match(enabledDaily.message, /已为本账户开启/);
  const enabledUsage = await rpc("usage", {
    provider,
    account: combinedAccount,
  });
  assert.match(enabledUsage.windows[4].display, /本账户已开启/);

  const checked = await rpc("checkin", {
    provider,
    account: combinedAccount,
  });
  assert.equal(checked.outcome, "claimed", checked.message);
  assert.equal(checked.credit, 0.41);
  assert.match(checked.message, /AI 资讯已发布/);
  assert.match(checked.message, /宝箱开启 3 次/);
  assert.equal(
    (
      await rpc("checkin", {
        provider,
        account: combinedAccount,
      })
    ).outcome,
    "done",
  );

  const beforeRefresh = JSON.parse(await readFile(authPath, "utf8"));
  beforeRefresh[combinedAccount].expires = Date.now() - 1;
  await writeFile(authPath, JSON.stringify(beforeRefresh));
  const refreshed = await rpc("keepSignedIn", {
    provider,
    account: combinedAccount,
  });
  assert.equal(refreshed.renewed, true, JSON.stringify(refreshed));
  const stored = JSON.parse(await readFile(authPath, "utf8"));
  const rows = Object.values(stored);
  assert.equal(rows.filter(({ type }) => type === "oauth").length, 1);
  assert.equal(rows.filter(({ type }) => type === "api").length, 2);
  assert.equal(
    stored[combinedAccount].refresh,
    `zenshi_session=${SECRETS.renewed}`,
  );
  assert.equal(
    stored[combinedAccount].access,
    `zenshi_session=${SECRETS.renewed}`,
  );
  assert.equal(stored[combinedAccount].key, SECRETS.primary);
  assert.deepEqual(stored[combinedAccount].metadata, {
    gateway: "primary",
  });
  assert.deepEqual(stored[apiAccounts[1]].metadata, {
    gateway: "china-mobile",
  });
  console.log(
    "Magpie Bun host smoke passed: session/API-key accounts, retry after HTTP 502, backup gateways, Chat SSE, per-account opt-in AI post with generated image, and all free raffle draws.",
  );
} finally {
  child.stdin.end();
  child.kill();
  await closed;
  if (
    dirname(resolve(directory)) === parent &&
    basename(directory).startsWith("zenshi-magpie-smoke-")
  ) {
    await rm(directory, { recursive: true });
  }
}
