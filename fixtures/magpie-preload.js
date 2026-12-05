import { ORIGIN } from "../src/api.js";
import { createMock, SECRETS } from "./zenshi-mock.js";

// Installed before the real Magpie host captures fetch. An unknown route
// cannot escape this process or reach the production Zenshi site.
const { fetch, state } = createMock({
  reset: new Date(Date.now() + 12 * 3_600_000).toISOString(),
});
let firstPrimaryList = true;
state.intercept = ({ origin, path, bearer }) => {
  if (origin !== ORIGIN || !path.startsWith("/v1/")) return;
  if (bearer === SECRETS.backup) return new Response(null, { status: 502 });
  if (bearer === SECRETS.primary && path === "/v1/models" && firstPrimaryList) {
    firstPrimaryList = false;
    return new Response(null, { status: 502 });
  }
};
globalThis.fetch = fetch;
