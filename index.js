import { createActivityStore } from "./src/activity-state.js";
import { createAttemptStore } from "./src/checkin.js";
import { createProvider } from "./src/provider.js";

export async function ZenshiForumPlugin(input) {
  const directory = input?.magpie ? input.directory : undefined;
  return createProvider({
    fetch: (...args) => globalThis.fetch(...args),
    attempts: createAttemptStore(directory),
    activity: createActivityStore(directory),
  });
}
