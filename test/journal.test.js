import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createActivityStore } from "../src/activity-state.js";

const accountId = "Zenshi-journal-test";
const day = "2026-12-26";

async function withStore(run) {
  const directory = await mkdtemp(join(tmpdir(), "zenshi-journal-"));
  try {
    await run(createActivityStore(directory), join(directory, "zenshi-forum", "daily-activity"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("concurrent activity begin publishes one complete lock", async () => {
  await withStore(async (store, root) => {
    const results = await Promise.all(
      Array.from({ length: 16 }, () => store.begin(accountId, day, "post")),
    );
    assert.equal(results.filter((result) => result.created).length, 1);
    assert.ok(results.every((result) => result.state.version === 1));

    const files = await readdir(root);
    assert.equal(files.filter((name) => name.endsWith("-post.json")).length, 1);
    assert.equal(files.filter((name) => name.endsWith(".tmp")).length, 0);
    const contents = await readFile(join(root, files[0]), "utf8");
    assert.ok(contents.length > 0);
    assert.equal(JSON.parse(contents).phase, "preparing");
  });
});

test("empty and invalid activity journals stay intact and block writes", async () => {
  await withStore(async (store, root) => {
    await store.begin(accountId, day, "draw");
    const [name] = await readdir(root);
    const path = join(root, name);

    await writeFile(path, "", { flag: "w" });
    await assert.rejects(store.begin(accountId, day, "draw"), (error) => {
      assert.equal(error.blocked, true);
      return true;
    });
    assert.equal(await readFile(path, "utf8"), "");

    const invalid = [
      { version: 2, day, kind: "draw", phase: "drawing" },
      { version: 1, day: "2026-12-25", kind: "draw", phase: "drawing" },
      { version: 1, day, kind: "post", phase: "drawing" },
      { version: 1, day, kind: "draw", phase: "mystery" },
    ];
    for (const record of invalid) {
      const contents = `${JSON.stringify(record)}\n`;
      await writeFile(path, contents, { flag: "w" });
      await assert.rejects(store.begin(accountId, day, "draw"), (error) => {
        assert.equal(error.blocked, true);
        return true;
      });
      assert.equal(await readFile(path, "utf8"), contents);
    }
  });
});

test("a damaged news claim is preserved and blocks the claim", async () => {
  await withStore(async (store, root) => {
    const url = "https://example.test/news/one";
    const identity = createHash("sha256").update(url).digest("hex");
    const path = join(root, "news-claims", `${day}-${identity}.json`);
    await mkdir(join(root, "news-claims"), { recursive: true });
    await writeFile(path, "", { flag: "wx" });

    await assert.rejects(store.claimNews(day, url), (error) => {
      assert.equal(error.blocked, true);
      return true;
    });
    assert.equal(await readFile(path, "utf8"), "");
  });
});
