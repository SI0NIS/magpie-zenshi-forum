// Synthetic Zenshi responses. Every request stays inside this process.
export const ORIGIN = "https://zenshi.cc.cd";
const NEWS_ORIGIN = "https://www.ithome.com";

export const SECRETS = {
  seed: "mock_zenshi_session_seed_0123456789",
  rotated: "mock_zenshi_session_rotated_0123456789",
  renewed: "mock_zenshi_session_renewed_0123456789",
  primary: "sk-mock-zenshi-key-primary-0001",
  backup: "sk-mock-zenshi-key-backup-0002",
  other: "sk-mock-zenshi-key-other-0003",
};

export const NOW = Date.parse("2026-12-05T00:30:00+08:00");
export const RESET = Date.parse("2026-12-06T00:00:00+08:00");

const json = (payload, init = {}) => Response.json(payload, init);

const MOCK_NEWS_XML = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
  <channel>
    <title>IT之家</title>
    <item>
      <title>OpenAI 发布新的智能体开发工具 &amp; 开发者能力更新</title>
      <link>https://www.ithome.com/0/000/001.htm</link>
      <description><![CDATA[<p>OpenAI 公布面向开发者的智能体工作流更新，重点改善长任务执行、工具调用和结果核验，并补充了部署与安全说明。</p><p>相关能力将逐步向 API 用户开放，开发者需要关注模型、权限和费用变化。</p>]]></description>
      <pubDate>Sat, 05 Dec 2026 00:10:00 +0800</pubDate>
      <media:content url="https://www.ithome.com/images/mock-ai.png" type="image/png" />
    </item>
  </channel>
</rss>`;

const MOCK_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lW0JxQAAAABJRU5ErkJggg==",
  "base64",
);

function loginResponse() {
  const headers = new Headers({ "Content-Type": "application/json" });
  headers.append("Set-Cookie", "unrelated=discard-me; Path=/; HttpOnly");
  headers.append(
    "Set-Cookie",
    `zenshi_session=${SECRETS.rotated}; Path=/; HttpOnly; Secure; SameSite=Lax`,
  );
  return json({ ok: true }, { headers });
}

function accountPayload(state) {
  return {
    account: {
      status: "ACTIVE",
      balanceCny: state.balance,
      usedCny: state.used,
      requestCount: state.requestCount,
      tokens: state.tokens,
    },
  };
}

function usagePayload(state, period) {
  return {
    period,
    usage: {
      models: state.usageModels,
    },
    subscriptionQuota: {
      subscription: state.subscription,
    },
  };
}

function checkinPayload(state) {
  return {
    ...(state.linkError ? { linkError: state.linkError } : {}),
    checkin: {
      claimed: state.claimed,
      pending: state.pending,
      rewardCents: state.rewardCents,
      ...(state.checkinText ? { errorMessage: state.checkinText } : {}),
    },
  };
}

function sessionAccepted(state, record) {
  return (
    state.sessionValid &&
    record.headers.get("cookie") === `zenshi_session=${SECRETS.rotated}`
  );
}

function raffleTaskCount(state) {
  return (
    (state.claimed ? 1 : 0) +
    (state.dailyFirstPost ? 1 : 0) +
    (state.longImagePost ? 1 : 0)
  );
}

function rafflePayload(state) {
  return {
    event: {
      id: "raffle_202612",
      name: "Zenshi 年度点数宝箱",
      startsAt: Date.parse("2026-12-01T00:00:00+08:00"),
      endsAt: Date.parse("2027-01-01T00:00:00+08:00"),
      status: "ACTIVE",
    },
    chancesAvailable: Math.max(0, raffleTaskCount(state) - state.drawsUsed),
    today: {
      login: state.claimed,
      loginChances: state.claimed ? 1 : 0,
      dailyFirstPost: state.dailyFirstPost,
      longImagePost: state.longImagePost,
      invites: 0,
    },
    mallPoints: state.mallPoints,
    totalDraws: state.raffleDraws.length,
    pity: {
      eligible: true,
      limit: 50,
      current: state.raffleDraws.length,
      remaining: 50 - state.raffleDraws.length,
      points: 5,
      tierLabel: "PREMIUM",
    },
    prizes: [],
    recentDraws: state.raffleDraws.slice(0, 6),
    serverNow: Date.now(),
  };
}

export function createMock({ reset = RESET, now = NOW } = {}) {
  const state = {
    reset,
    requests: [],
    sessionValid: true,
    requireTwoFactor: false,
    requireEmailVerification: false,
    loginStatus: 200,
    accountStatus: 200,
    usageStatus: 200,
    balance: 12.34,
    used: 5.67,
    requestCount: 42,
    subscription: {
      planTitle: "Zenshi Plus",
      totalCny: 30,
      remainingCny: 21.5,
      endAt: Date.parse("2026-12-20T00:00:00+08:00"),
    },
    tokens: [
      {
        id: 11,
        name: "desktop",
        status: "active",
        maskedKey: "sk-mock...0001",
        createdAt: Date.parse("2026-12-01T08:00:00+08:00"),
        usedCny: 1.23,
      },
      {
        id: 12,
        name: "codex",
        status: "exhausted",
        maskedKey: "sk-mock...0002",
        createdAt: Date.parse("2026-12-02T08:00:00+08:00"),
        usedCny: 4.56,
      },
      {
        id: 13,
        name: "expired",
        status: "expired",
        maskedKey: "sk-mock...0003",
        createdAt: Date.parse("2026-12-03T08:00:00+08:00"),
        usedCny: 0,
      },
      {
        id: 14,
        name: "disabled",
        status: "disabled",
        maskedKey: "sk-mock...0004",
        createdAt: Date.parse("2026-12-04T08:00:00+08:00"),
        usedCny: 0,
      },
    ],
    usageModels: [
      {
        name: "deepseek-v4.1-flash",
        requests: 7,
        inputTokens: 900,
        outputTokens: 142,
        quota: 0.032,
        spendCny: 0.032,
      },
      {
        name: "gpt-6.2-sol",
        requests: 2,
        inputTokens: 200,
        outputTokens: 50,
        quota: 0.013,
        spendCny: 0.013,
      },
    ],
    claimed: false,
    pending: false,
    rewardCents: 41,
    checkinText: "",
    linkError: "",
    challenge: false,
    claims: 0,
    claimError: "",
    chatStatus: 200,
    stream: true,
    dailyFirstPost: false,
    longImagePost: false,
    drawSettlement: false,
    posts: [],
    media: [],
    postStatus: "APPROVED",
    postError: "",
    drawError: "",
    drawsUsed: 0,
    raffleDraws: [],
    mallPoints: 20,
    intercept: null,
  };

  const fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (
      url.origin !== ORIGIN &&
      url.origin !== NEWS_ORIGIN &&
      !(
        url.origin === "https://zenshi-h8pm.go.altare.global" &&
        ["/v1/models", "/v1/chat/completions"].includes(url.pathname)
      )
    )
      throw new Error("the mock forbids requests outside Zenshi");
    const headers = new Headers(
      init.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const method =
      init.method ?? (input instanceof Request ? input.method : "GET");
    const body =
      init.body ?? (input instanceof Request ? await input.clone().text() : "");
    const record = {
      origin: url.origin,
      path: url.pathname,
      method,
      headers,
      body,
      params: url.searchParams,
      bearer: headers.get("authorization")?.replace(/^Bearer\s+/i, ""),
    };
    state.requests.push(record);
    if (record.path === "/api/auth/login" && method === "POST") {
      try {
        state.loginBody = JSON.parse(String(body || "{}"));
      } catch {
        state.loginBody = undefined;
      }
    }
    const override = await state.intercept?.(record, state);
    if (override) return override;

    if (url.origin === NEWS_ORIGIN) {
      if (record.path === "/rss/")
        return new Response(MOCK_NEWS_XML.replace(/<pubDate>.*?<\/pubDate>/u,
          `<pubDate>${new Date(now - 20 * 60_000).toUTCString()}</pubDate>`), {
          headers: { "Content-Type": "application/rss+xml; charset=utf-8" },
        });
      if (record.path === "/images/mock-ai.png")
        return new Response(MOCK_PIXEL_PNG, {
          headers: { "Content-Type": "image/png" },
        });
      return new Response(null, { status: 404 });
    }

    if (record.path === "/api/auth/login" && method === "POST") {
      if (state.loginStatus !== 200) {
        return json(
          {
            error: {
              code: "invalid_credentials",
              message: "synthetic login failure",
            },
          },
          { status: state.loginStatus },
        );
      }
      const submitted = JSON.parse(String(body || "{}"));
      state.loginBody = submitted;
      if (state.requireTwoFactor)
        return json({ requiresTwoFactor: true, challengeToken: "challenge" });
      if (state.requireEmailVerification)
        return json({ requiresEmailVerification: true });
      return loginResponse();
    }

    if (record.path === "/api/auth/session") {
      if (
        !state.sessionValid ||
        record.headers.get("cookie") !== `zenshi_session=${SECRETS.rotated}`
      ) {
        return json(
          {
            error: {
              code: "not_authenticated",
              message: "synthetic session expired",
            },
          },
          { status: 401 },
        );
      }
      return json({
        user: {
          id: 5,
          username: "synthetic",
          email: "synthetic@example.test",
        },
      });
    }

    const needsSession =
      record.path === "/api/forum/platform/account" ||
      record.path === "/api/forum/platform/usage" ||
      record.path === "/api/forum/daily-checkin" ||
      record.path === "/api/forum/media" ||
      record.path === "/api/forum/posts" ||
      record.path.startsWith("/api/forum/posts/") ||
      record.path === "/api/forum/raffle" ||
      record.path === "/api/forum/raffle/draw";
    if (needsSession) {
      if (!sessionAccepted(state, record)) {
        return json(
          {
            error: {
              code: "not_authenticated",
              message: "synthetic session expired",
            },
          },
          { status: 401 },
        );
      }
      if (record.path === "/api/forum/platform/account") {
        if (state.accountStatus !== 200)
          return json(
            { error: { code: "synthetic", message: "account unavailable" } },
            { status: state.accountStatus },
          );
        return json(accountPayload(state));
      }
      if (record.path === "/api/forum/platform/usage") {
        if (state.usageStatus !== 200)
          return json(
            { error: { code: "synthetic", message: "usage unavailable" } },
            { status: state.usageStatus },
          );
        return json(
          usagePayload(state, record.params.get("period") || "today"),
        );
      }
      if (record.path === "/api/forum/daily-checkin") {
        if (method === "GET") return json(checkinPayload(state));
        if (method === "POST") {
          state.claims += 1;
          if (state.challenge) {
            return json(
              {
                error: {
                  code: "turnstile_required",
                  message: "synthetic human verification",
                },
              },
              { status: 403 },
            );
          }
          if (state.claimError === "unknown")
            throw new Error("synthetic lost check-in response");
          state.claimed = true;
          if (state.claimError === "after-commit")
            throw new Error("synthetic lost check-in reply");
          return json(checkinPayload(state));
        }
      }
      if (record.path === "/api/forum/media" && method === "POST") {
        const file =
          record.body && typeof record.body.get === "function"
            ? record.body.get("file")
            : null;
        if (!file)
          return json(
            {
              error: {
                code: "file_required",
                message: "synthetic missing image",
              },
            },
            { status: 400 },
          );
        const media = {
          id: `media_${state.media.length + 1}`,
          url: `${ORIGIN}/media/mock_${state.media.length + 1}.png`,
          contentType: file.type,
          size: file.size,
        };
        state.media.push(media);
        return json({ media });
      }
      if (record.path === "/api/forum/posts" && method === "POST") {
        let submitted;
        try {
          submitted = JSON.parse(String(record.body || "{}"));
        } catch {
          submitted = {};
        }
        const content =
          typeof submitted.content === "string" ? submitted.content.trim() : "";
        const mediaIds = Array.isArray(submitted.mediaIds)
          ? submitted.mediaIds
          : [];
        if ([...content].length < 100 || !mediaIds.length)
          return json(
            {
              error: {
                code: "too_short",
                message: "synthetic post needs 100 characters and an image",
              },
            },
            { status: 400 },
          );
        const post = {
          id: `post_${state.posts.length + 1}`,
          content,
          media: mediaIds.map((id) => state.media.find((row) => row.id === id)),
          mediaIds,
          board: submitted.board,
          section: submitted.section,
          postType: submitted.postType,
          contentFormat: submitted.contentFormat,
          minTrustLevel: submitted.minTrustLevel,
          status: state.postStatus,
          createdAt: Date.now(),
        };
        state.posts.push(post);
        if (post.status === "APPROVED") {
          state.dailyFirstPost = true;
          state.longImagePost = [...content].length >= 100 && mediaIds.length > 0;
        }
        if (state.postError === "after-commit")
          throw new Error("synthetic lost post response");
        return json({ post });
      }
      if (
        record.path.startsWith("/api/forum/posts/") &&
        method === "GET"
      ) {
        const id = record.path.slice("/api/forum/posts/".length);
        const post = state.posts.find((row) => row.id === id);
        return post
          ? json({ post })
          : json({ error: { code: "not_found", message: "post missing" } }, { status: 404 });
      }
      if (record.path === "/api/forum/raffle" && method === "GET")
        return json(rafflePayload(state));
      if (record.path === "/api/forum/raffle/draw" && method === "POST") {
        const before = rafflePayload(state);
        if (before.chancesAvailable < 1)
          return json(
            {
              error: {
                code: "no_chances",
                message: "synthetic no raffle chances",
              },
            },
            { status: 409 },
          );
        state.drawsUsed += 1;
        if (state.drawSettlement) {
          return json({
            settlement: { message: "synthetic settlement complete" },
            chancesAvailable: rafflePayload(state).chancesAvailable,
          });
        }
        const pointsAwarded = 1 + (state.raffleDraws.length % 3);
        const draw = {
          id: `raffle_draw_${state.raffleDraws.length + 1}`,
          label: "安慰奖",
          amountCents: 0,
          pointsAwarded,
          status: "SETTLED",
          message: `获得安慰奖，${pointsAwarded} 商城点数已到账`,
          createdAt: Date.now(),
          settledAt: Date.now(),
          tier: "CONSOLATION",
        };
        state.mallPoints += pointsAwarded;
        state.raffleDraws.unshift(draw);
        if (state.drawError === "after-commit")
          throw new Error("synthetic lost raffle response");
        return json({
          draw,
          settlement: { message: draw.message },
          chancesAvailable: rafflePayload(state).chancesAvailable,
          pity: rafflePayload(state).pity,
          triggeredPity: false,
        });
      }
    }

    if (record.path === "/v1/models") {
      const key = record.bearer;
      if (![SECRETS.primary, SECRETS.backup].includes(key)) {
        return json(
          {
            error: {
              message: "synthetic invalid key",
              type: "new_api_error",
            },
          },
          { status: 401 },
        );
      }
      return json({
        object: "list",
        data: [
          { id: "shared-model", display_name: "Shared Model" },
          {
            id: key === SECRETS.primary ? "primary-model" : "backup-model",
            display_name: key === SECRETS.primary ? "Primary" : "Backup",
          },
        ],
      });
    }

    if (record.path === "/v1/chat/completions" && method === "POST") {
      if (state.chatStatus >= 300 && state.chatStatus < 400) {
        return new Response(null, {
          status: state.chatStatus,
          headers: { Location: "https://different.invalid/redirected" },
        });
      }
      if (state.chatStatus >= 400) {
        return json(
          { error: { message: "synthetic upstream refusal" } },
          {
            status: state.chatStatus,
            headers: { "Retry-After": "15" },
          },
        );
      }
      const data = JSON.parse(String(body || "{}"));
      if (data.stream) {
        return new Response(
          'data: {"id":"chatcmpl_mock","choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
          {
            headers: {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Set-Cookie": "never=forward",
            },
          },
        );
      }
      return json({
        id: "chatcmpl_mock",
        object: "chat.completion",
        choices: [{ message: { role: "assistant", content: "ok" } }],
      });
    }

    return json({ error: { message: "not found" } }, { status: 404 });
  };

  return { fetch, state };
}
