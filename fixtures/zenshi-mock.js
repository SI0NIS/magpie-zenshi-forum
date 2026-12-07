// Synthetic Zenshi responses. Every request stays inside this process.
export const ORIGIN = "https://zenshi.cc.cd";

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
    checkin: {
      claimed: state.claimed,
      pending: state.pending,
      rewardCents: state.rewardCents,
      ...(state.checkinText ? { errorMessage: state.checkinText } : {}),
    },
  };
}

export function createMock({ reset = RESET } = {}) {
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
    challenge: false,
    claims: 0,
    claimError: "",
    chatStatus: 200,
    stream: true,
    intercept: null,
  };

  const fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (
      url.origin !== ORIGIN &&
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
      record.path === "/api/forum/daily-checkin";
    if (needsSession) {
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
