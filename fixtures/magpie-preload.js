import { createMock } from "./zenshi-mock.js";

// Installed before the real Magpie host captures fetch. An unknown route
// cannot escape this process or reach the production Zenshi site.
const { fetch } = createMock({
  reset: new Date(Date.now() + 12 * 3_600_000).toISOString(),
});
globalThis.fetch = fetch;
