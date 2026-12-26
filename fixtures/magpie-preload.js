import { ORIGIN } from "../src/api.js";
import { createMock, SECRETS } from "./zenshi-mock.js";

// Installed before the real Magpie host captures fetch. An unknown route
// cannot escape this process or reach the production Zenshi site.
const { fetch, state } = createMock({
  now: Date.now(),
  reset: new Date(Date.now() + 12 * 3_600_000).toISOString(),
});
let firstPrimaryList = true;
let sessionCalls = 0;
state.intercept = ({ origin, path, bearer }) => {
  if (origin === ORIGIN && path === "/api/auth/session") {
    sessionCalls += 1;
    // The host only reports renewed=true when the stored secret changes.
    // The third session read is the deliberately expired combined account's
    // renewal, so answer it with a rotated cookie just like a real session.
    if (sessionCalls === 3) {
      const headers = new Headers({ "Content-Type": "application/json" });
      headers.append(
        "Set-Cookie",
        `zenshi_session=${SECRETS.renewed}; Path=/; HttpOnly; Secure; SameSite=Lax`,
      );
      return Response.json(
        {
          user: {
            id: 5,
            username: "synthetic",
            email: "synthetic@example.test",
          },
        },
        { headers },
      );
    }
  }
  if (origin !== ORIGIN || !path.startsWith("/v1/")) return;
  if (bearer === SECRETS.backup) return new Response(null, { status: 502 });
  if (bearer === SECRETS.primary && path === "/v1/models" && firstPrimaryList) {
    firstPrimaryList = false;
    return new Response(null, { status: 502 });
  }
};
globalThis.fetch = fetch;
