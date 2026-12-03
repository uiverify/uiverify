import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { list } from "tar";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  bundleContentHash,
  createBundle,
  failedTestCaptures,
  failedTestsLine,
  finalizeArchiveIfNeeded,
  finalizeScreenshots,
  bundleGraph,
  isStorybookStaticDir,
  readArchiveProducer,
} from "./bundle";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vt-bundle-test-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeSnapshot(name: string, snap: Record<string, unknown>): void {
  const snapshotsDir = path.join(dir, "snapshots");
  fs.mkdirSync(snapshotsDir, { recursive: true });
  fs.writeFileSync(path.join(snapshotsDir, name), JSON.stringify(snap));
}

describe("finalizeArchiveIfNeeded", () => {
  it("assembles index.json from per-snapshot files, keeping only id/title/name + the relative path", () => {
    writeSnapshot("login-abc123.json", {
      id: "login.spec.ts::logs in",
      title: "login.spec.ts",
      name: "",
      dom: { some: "big payload" },
      resources: {},
    });
    writeSnapshot("cart-def456.json", {
      id: "cart.spec.ts::checkout::after submit",
      title: "cart.spec.ts::checkout",
      name: "after submit",
      dom: {},
      resources: {},
    });

    finalizeArchiveIfNeeded(dir);

    const index = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
    expect(index.v).toBe(1);
    expect(index.entries["login.spec.ts::logs in"]).toEqual({
      id: "login.spec.ts::logs in",
      type: "story",
      title: "login.spec.ts",
      name: "",
      snapshot: path.join("snapshots", "login-abc123.json"),
    });
    expect(index.entries["cart.spec.ts::checkout::after submit"]).toMatchObject({
      type: "story",
      name: "after submit",
      snapshot: path.join("snapshots", "cart-def456.json"),
    });
    // The heavy dom/resources payload is dropped from the manifest.
    expect(index.entries["login.spec.ts::logs in"]).not.toHaveProperty("dom");
  });

  it("is a no-op for a Storybook static dir, even one that ships a snapshots/ asset dir", () => {
    const existing = { v: 1, entries: { "existing--story": { id: "existing--story" } } };
    fs.writeFileSync(path.join(dir, "iframe.html"), "<html></html>");
    fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify(existing));
    writeSnapshot("ignored-000.json", { id: "x", title: "x", name: "" });

    finalizeArchiveIfNeeded(dir);

    expect(JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"))).toEqual(existing);
  });

  // A local re-run over the same archive dir: the manifest from the first upload must not hide the
  // tests (and designs) the second run added.
  it("rebuilds a manifest left by an earlier run from the snapshots now on disk", () => {
    writeSnapshot("a.json", { id: "a", title: "t", name: "", dom: {}, resources: {} });
    finalizeArchiveIfNeeded(dir);
    writeSnapshot("b.json", { id: "b", title: "t", name: "", dom: {}, resources: {}, baselineImage: "design/abc.png" });

    finalizeArchiveIfNeeded(dir);

    const index = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
    expect(Object.keys(index.entries).sort()).toEqual(["a", "b"]);
    expect(index.entries.b.baselineImage).toBe("design/abc.png");
  });

  it("removes a leftover manifest when the snapshots dir is now empty, so the upload is refused", async () => {
    writeSnapshot("a.json", { id: "a", title: "t", name: "", dom: {}, resources: {} });
    finalizeArchiveIfNeeded(dir);
    fs.rmSync(path.join(dir, "snapshots", "a.json"));

    await expect(createBundle(dir, path.join(os.tmpdir(), `vt-empty-${process.pid}.tgz`))).rejects.toThrow(
      /nothing to upload/,
    );
    expect(fs.existsSync(path.join(dir, "index.json"))).toBe(false);
  });

  it("does nothing when there is no snapshots dir", () => {
    finalizeArchiveIfNeeded(dir);
    expect(fs.existsSync(path.join(dir, "index.json"))).toBe(false);
  });


  it("lifts the capture-SDK producer from the snapshots into the manifest", () => {
    const producer = { name: "@uiverify/playwright", version: "1.2.3" };
    writeSnapshot("a.json", { id: "a", title: "t", name: "", dom: {}, resources: {}, producer });
    writeSnapshot("b.json", { id: "b", title: "t", name: "", dom: {}, resources: {}, producer });

    finalizeArchiveIfNeeded(dir);

    expect(JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8")).producer).toEqual(producer);
  });

  // The zod schema strips unknown keys, so a field the CLI doesn't list silently never reaches UI Verify.
  it("lifts a snapshot's design baseline into the manifest", () => {
    writeSnapshot("a.json", { id: "a", title: "t", name: "", dom: {}, resources: {}, baselineImage: "design/abc.png" });
    writeSnapshot("b.json", { id: "b", title: "t", name: "", dom: {}, resources: {} });

    finalizeArchiveIfNeeded(dir);

    const index = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
    expect(index.entries.a.baselineImage).toBe("design/abc.png");
    expect(index.entries.b).not.toHaveProperty("baselineImage");
  });

  /** Catches the zod schema stripping the marker, so a failed test's capture reached UI Verify as a change. */
  it("lifts a failed test's marker into the manifest, stripped and capped", () => {
    const message = `\u001b[31mexpected\u001b[39m\u0007 ${"x".repeat(5000)}`;
    writeSnapshot("a.json", { id: "a", title: "t", name: "", dom: {}, resources: {}, testFailure: { message } });
    writeSnapshot("b.json", { id: "b", title: "t", name: "", dom: {}, resources: {}, testFailure: {} });
    writeSnapshot("c.json", { id: "c", title: "t", name: "", dom: {}, resources: {}, testFailure: "not an object" });

    finalizeArchiveIfNeeded(dir);

    const index = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
    expect(index.entries.a.testFailure.message).toMatch(/^expected x+$/);
    expect(index.entries.a.testFailure.message).toHaveLength(4000);
    expect(index.entries.b.testFailure).toEqual({ message: "The test failed." });
    expect(index.entries.c).not.toHaveProperty("testFailure");
  });

  /** Catches the cap cutting an emoji in half, which leaves a lone surrogate in the manifest. */
  it("caps a failed test's message without splitting a character", () => {
    const message = `${"x".repeat(3999)}\u{1F600}`;
    writeSnapshot("a.json", { id: "a", title: "t", name: "", dom: {}, resources: {}, testFailure: { message } });

    finalizeArchiveIfNeeded(dir);

    const index = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
    expect(index.entries.a.testFailure.message).toBe("x".repeat(3999));
  });

  /** Catches a failure kept only in the file's own marker: another project of the same spec writing the same
   *  snapshot id after the failed test would upload it as an ordinary screenshot. */
  it("lists a capture a failed attempt lists as a failed test, though its file carries no marker", () => {
    writeSnapshot("a.json", { id: "a", title: "t", name: "", dom: {}, resources: {} });
    fs.mkdirSync(path.join(dir, "attempts"));
    const entry = { file: "snapshots/a.json", sha256: "0", failure: "\u001b[31mboom\u001b[39m" };
    fs.writeFileSync(path.join(dir, "attempts", "1.json"), JSON.stringify({ v: 1, testId: "t", kept: [entry], current: null }));

    finalizeArchiveIfNeeded(dir);

    const index = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
    expect(index.entries.a.testFailure).toEqual({ message: "boom" });
  });

  /** Catches an attempt whose runner never gave a verdict (a crashed worker) being trusted as a pass. */
  it("lists the captures of a test attempt that never got a verdict as failed tests", () => {
    writeSnapshot("a.json", { id: "a", title: "t", name: "", dom: {}, resources: {} });
    writeSnapshot("b.json", { id: "b", title: "t", name: "", dom: {}, resources: {} });
    fs.mkdirSync(path.join(dir, "attempts"));
    const record = (current: unknown, kept: unknown) => JSON.stringify({ v: 1, testId: "t", kept, current });
    fs.writeFileSync(path.join(dir, "attempts", "1.json"), record([{ file: "snapshots/a.json", sha256: "0" }], []));
    fs.writeFileSync(path.join(dir, "attempts", "2.json"), record(null, [{ file: "snapshots/b.json", sha256: "0" }]));

    finalizeArchiveIfNeeded(dir);

    const index = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
    expect(index.entries.a.testFailure).toEqual({ message: "The test did not finish." });
    expect(index.entries.b).not.toHaveProperty("testFailure");
  });

  /** Catches the new fields changing what an older SDK's archive uploads. */
  it("builds an older SDK's archive into the same manifest, byte for byte", () => {
    const producer = { name: "@uiverify/playwright", version: "1.5.2" };
    writeSnapshot("a-1.json", { id: "a", title: "t", name: "", dom: {}, resources: {}, producer, sourcePath: "a.spec.ts" });
    writeSnapshot("b-2.json", { id: "b", title: "t", name: "n", dom: {}, resources: {}, baselineImage: "design/x.png" });

    finalizeArchiveIfNeeded(dir);

    expect(fs.readFileSync(path.join(dir, "index.json"), "utf8")).toBe(
      JSON.stringify(
        {
          v: 1,
          entries: {
            a: { id: "a", type: "story", title: "t", name: "", snapshot: path.join("snapshots", "a-1.json"), sourcePath: "a.spec.ts" },
            b: { id: "b", type: "story", title: "t", name: "n", snapshot: path.join("snapshots", "b-2.json"), baselineImage: "design/x.png" },
          },
          producer,
        },
        null,
        2,
      ),
    );
  });

  it("omits producer when the snapshots carry none (a pre-stamp SDK)", () => {
    writeSnapshot("a.json", { id: "a", title: "t", name: "", dom: {}, resources: {} });
    finalizeArchiveIfNeeded(dir);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"))).not.toHaveProperty("producer");
  });
});

describe("the captures of failed tests", () => {
  it("are named in one line, by id", () => {
    writeSnapshot("a.json", { id: "b > fails", title: "t", name: "", dom: {}, resources: {}, testFailure: { message: "m" } });
    writeSnapshot("b.json", { id: "a > fails", title: "t", name: "", dom: {}, resources: {}, testFailure: { message: "m" } });
    writeSnapshot("c.json", { id: "passes", title: "t", name: "", dom: {}, resources: {} });
    finalizeArchiveIfNeeded(dir);

    expect(failedTestsLine(failedTestCaptures(dir), "uiverify-archive")).toBe(
      "2 captures come from failed tests: a > fails, b > fails. If a test was removed or not re-run, delete uiverify-archive and run your tests again.",
    );
    expect(failedTestsLine(["a"], "out")).toBe(
      "1 capture comes from failed tests: a. If a test was removed or not re-run, delete out and run your tests again.",
    );
  });

  it("print nothing when no capture comes from a failed test", () => {
    writeSnapshot("c.json", { id: "passes", title: "t", name: "", dom: {}, resources: {} });
    finalizeArchiveIfNeeded(dir);
    expect(failedTestsLine(failedTestCaptures(dir), "uiverify-archive")).toBeNull();
  });
});

describe("readArchiveProducer", () => {
  it("reads the producer the finalize step stamped into index.json", () => {
    const producer = { name: "@uiverify/vitest", version: "0.9.0" };
    writeSnapshot("a.json", { id: "a", title: "t", name: "", dom: {}, resources: {}, producer });
    finalizeArchiveIfNeeded(dir);
    expect(readArchiveProducer(dir)).toEqual(producer);
  });

  it("returns null for a Storybook bundle (index.json with no producer) and a missing/garbage index", () => {
    fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify({ v: 1, entries: {} }));
    expect(readArchiveProducer(dir)).toBeNull();
    fs.rmSync(path.join(dir, "index.json"));
    expect(readArchiveProducer(dir)).toBeNull();
    fs.writeFileSync(path.join(dir, "index.json"), "not json{");
    expect(readArchiveProducer(dir)).toBeNull();
  });
});

describe("bundleGraph", () => {
  /** A Storybook static build: the preview frame plus its manifest. */
  function storybookDir(): void {
    fs.writeFileSync(path.join(dir, "iframe.html"), "<html></html>");
    fs.writeFileSync(path.join(dir, "index.json"), "{}");
  }
  const VITEST = { name: "@uiverify/vitest", version: "1.6.0" };
  const PLAYWRIGHT = { name: "@uiverify/playwright", version: "1.4.0" };
  const writeStats = (stats: unknown): void =>
    fs.writeFileSync(path.join(dir, "preview-stats.json"), JSON.stringify(stats));

  it("names the missing graph for a Storybook dir built without --stats-json", () => {
    storybookDir();
    expect(bundleGraph(dir, null)).toBe("storybook-no-graph");
  });

  it("reads a Storybook dir with preview-stats.json as a graph", () => {
    storybookDir();
    writeStats({ modules: [] });
    expect(bundleGraph(dir, null)).toBe("graph");
  });

  it("tells a graphless Vitest archive apart from any other archive", () => {
    writeSnapshot("a.json", { id: "a", title: "a", name: "" });
    expect(bundleGraph(dir, { name: "@uiverify/vitest", version: "1.5.0" })).toBe("vitest-no-graph");
    // 1.6.0+ withholds the graph on purpose (no git, colliding paths), so upgrading is not the fix.
    expect(bundleGraph(dir, VITEST)).toBe("vitest-graph-withheld");
    expect(bundleGraph(dir, { name: "@uiverify/vitest", version: "2.0.0" })).toBe("vitest-graph-withheld");
    expect(bundleGraph(dir, PLAYWRIGHT)).toBe("archive-no-graph");
    expect(bundleGraph(dir, null)).toBe("archive-no-graph");
  });

  // An older @uiverify/vitest can emit a graph that names only Angular's bundled chunks, so a changed
  // component maps to no test: the default must not act on a graph the SDK didn't check.
  it("reads a Vitest graph without the source-check stamp as unchecked, and with it as a graph", () => {
    writeSnapshot("a.json", { id: "a", title: "a", name: "" });
    writeStats({ modules: [] });
    expect(bundleGraph(dir, VITEST)).toBe("unchecked-graph");
    writeStats({ modules: [], uiverify: { sourceChecked: true } });
    expect(bundleGraph(dir, VITEST)).toBe("graph");
    fs.writeFileSync(path.join(dir, "preview-stats.json"), "not json{");
    expect(bundleGraph(dir, VITEST)).toBe("unchecked-graph");
  });

  // Whoever writes a graph for a Playwright archive by hand owns its contents; there is no SDK stamp to ask for.
  it("trusts a graph from any other producer as-is", () => {
    writeSnapshot("a.json", { id: "a", title: "a", name: "" });
    writeStats({ modules: [] });
    expect(bundleGraph(dir, PLAYWRIGHT)).toBe("graph");
  });

  // `createBundle` writes index.json into the user's archive dir, so a retried CI step or any local
  // re-run sees a *finalized* archive — it must not start reading as Storybook.
  it("still reads a CLI-finalized archive as an archive, not as Storybook", () => {
    writeSnapshot("login-abc123.json", { id: "a", title: "a", name: "" });
    finalizeArchiveIfNeeded(dir);
    expect(fs.existsSync(path.join(dir, "index.json"))).toBe(true);
    expect(bundleGraph(dir, PLAYWRIGHT)).toBe("archive-no-graph");
  });

  // A Storybook build can copy a `snapshots/` asset dir into its output; that must not read as an
  // archive and produce archive advice for a bundle that just needs --stats-json.
  it("still names Storybook's missing graph for a Storybook dir that contains a snapshots/ asset folder", () => {
    storybookDir();
    writeSnapshot("some-asset.json", { id: "a", title: "a", name: "" });
    expect(bundleGraph(dir, null)).toBe("storybook-no-graph");
  });
});

describe("isStorybookStaticDir", () => {
  // Drives whether `check` requires --target: a Storybook build is monolithic (whole suite), so a preview
  // must name what to render; an archive/screenshot is already scoped to what was uploaded.
  it("is true for a built Storybook (has iframe.html)", () => {
    fs.writeFileSync(path.join(dir, "iframe.html"), "<html></html>");
    expect(isStorybookStaticDir(dir)).toBe(true);
  });

  it("is false for a capture archive (snapshots/, no iframe.html)", () => {
    writeSnapshot("login-abc123.json", { id: "a", title: "a", name: "" });
    expect(isStorybookStaticDir(dir)).toBe(false);
  });

  it("is false for a CLI-finalized archive (index.json but no iframe.html)", () => {
    writeSnapshot("login-abc123.json", { id: "a", title: "a", name: "" });
    finalizeArchiveIfNeeded(dir);
    expect(isStorybookStaticDir(dir)).toBe(false);
  });

  it("is false for a dir that doesn't exist (the real missing-bundle error surfaces at upload)", () => {
    expect(isStorybookStaticDir(path.join(dir, "nope"))).toBe(false);
  });
});

describe("finalizeScreenshots", () => {
  function writeImage(rel: string): void {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, "not-a-real-png-but-finalize-only-reads-names");
  }

  it("assembles a manifest keyed by the POSIX path with the extension dropped", () => {
    writeImage(path.join("checkout", "mobile", "cart.png"));
    writeImage("home.png");
    writeImage(path.join("nested", "deep", "profile.jpeg"));

    finalizeScreenshots(dir);

    const index = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
    expect(index.v).toBe(1);
    expect(index.entries["checkout/mobile/cart"]).toEqual({
      id: "checkout/mobile/cart",
      type: "story",
      title: "checkout/mobile",
      name: "cart",
      image: "checkout/mobile/cart.png",
    });
    // A top-level image has no group title.
    expect(index.entries["home"]).toEqual({ id: "home", type: "story", title: "", name: "home", image: "home.png" });
    // jpeg is accepted too.
    expect(index.entries["nested/deep/profile"]?.image).toBe("nested/deep/profile.jpeg");
  });

  it("throws when the directory has no images", () => {
    fs.writeFileSync(path.join(dir, "readme.txt"), "x");
    expect(() => finalizeScreenshots(dir)).toThrow(/no screenshots/);
  });

  it("throws when two images reduce to the same id", () => {
    writeImage("cart.png");
    writeImage("cart.jpg");
    expect(() => finalizeScreenshots(dir)).toThrow(/same id "cart"/);
  });
})

describe("bundleContentHash", () => {
  /** Write a static dir with the given files (POSIX-relative paths), tar it, and return its hash. */
  async function hashOf(files: Record<string, string>): Promise<string> {
    const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), "vt-hash-src-"));
    const tgz = path.join(dir, `bundle-${Math.random().toString(36).slice(2)}.tgz`);
    try {
      for (const [rel, content] of Object.entries(files)) {
        const abs = path.join(staticDir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content);
      }
      await createBundle(staticDir, tgz);
      return await bundleContentHash(tgz);
    } finally {
      fs.rmSync(staticDir, { recursive: true, force: true });
    }
  }

  const base = {
    "iframe.html": "<html></html>",
    "index.json": '{"v":5,"entries":{"btn--default":{"id":"btn--default","type":"story"}}}',
    "assets/app.js": "console.log(1)",
    "project.json": '{"generatedAt":"2026-01-01"}',
    "preview-stats.json": '{"modules":[]}',
  };

  it("is tagged v1 and deterministic across identical bundles", async () => {
    const a = await hashOf(base);
    const b = await hashOf(base);
    expect(a).toMatch(/^v1:[0-9a-f]{64}$/);
    expect(a).toBe(b);
  });

  it("ignores project.json and preview-stats.json (the metadata that varies run-to-run)", async () => {
    const a = await hashOf(base);
    // Same rendered assets, only the excluded metadata differs -> same hash (a real CI re-run).
    const b = await hashOf({
      ...base,
      "project.json": '{"generatedAt":"2026-09-18"}',
      "preview-stats.json": '{"modules":[{"name":"./x"}]}',
    });
    expect(b).toBe(a);
  });

  it("changes when a rendered asset changes", async () => {
    const a = await hashOf(base);
    const b = await hashOf({ ...base, "assets/app.js": "console.log(2)" });
    expect(b).not.toBe(a);
  });

  /** Catches the SDKs' machine-local attempts records reaching the upload: they differ on every run, so
   *  the same-commit rebuild skip would never match. */
  it("leaves a capture archive's attempts records out of the upload and the hash", async () => {
    const archive = { "snapshots/a.json": JSON.stringify({ id: "a", title: "t", name: "", dom: {}, resources: {} }) };
    const a = await hashOf({ ...archive, "attempts/1.json": '{"v":1,"testId":"x","kept":[],"current":null}' });
    const b = await hashOf({ ...archive, "attempts/1.json": '{"v":1,"testId":"y","kept":[],"current":null}' });
    expect(b).toBe(a);
    const staticDir = fs.mkdtempSync(path.join(dir, "archive-"));
    fs.mkdirSync(path.join(staticDir, "attempts"));
    fs.writeFileSync(path.join(staticDir, "attempts", "1.json"), "{}");
    fs.mkdirSync(path.join(staticDir, "snapshots"));
    fs.writeFileSync(path.join(staticDir, "snapshots", "a.json"), archive["snapshots/a.json"]);
    const tgz = path.join(dir, "listed.tgz");
    await createBundle(staticDir, tgz);
    const names: string[] = [];
    await list({ file: tgz, onentry: (entry) => names.push(entry.path) });
    expect(names.some((name) => name.includes("attempts"))).toBe(false);
    expect(names).toContain("./snapshots/a.json");
  });
})

describe("createBundle", () => {
  /** The real failure: a Vitest run that captured nothing left an empty dir, which uploaded as an empty
   *  tarball and left the build stuck server-side. It must be refused before anything is registered. */
  it("refuses an empty static dir with a hint, instead of tarring nothing", async () => {
    await expect(createBundle(dir, path.join(os.tmpdir(), "vt-empty.tgz"))).rejects.toThrow(
      /nothing to upload in .*@uiverify\/vitest in browser mode/,
    );
    await expect(createBundle(dir, path.join(os.tmpdir(), "vt-empty.tgz"))).rejects.toThrow(
      /Playwright test that never loads anything into the built-in `page`/,
    );
  });

  it("refuses an archive whose snapshots dir holds no captures, leaving no stale manifest behind", async () => {
    fs.mkdirSync(path.join(dir, "snapshots"));
    await expect(createBundle(dir, path.join(os.tmpdir(), "vt-empty-snaps.tgz"))).rejects.toThrow(/nothing to upload/);
    // A later run that does capture must be finalized fresh, not shadowed by an empty index.json.
    expect(fs.existsSync(path.join(dir, "index.json"))).toBe(false);
  });

  it("refuses a manifest with no entries map at all", async () => {
    fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify({ v: 5 }));
    await expect(createBundle(dir, path.join(os.tmpdir(), "vt-no-map.tgz"))).rejects.toThrow(/nothing to upload/);
  });

  it("refuses a manifest that lists no entries (an archive finalized with nothing captured)", async () => {
    fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify({ v: 1, entries: {} }));
    await expect(createBundle(dir, path.join(os.tmpdir(), "vt-empty-index.tgz"))).rejects.toThrow(/nothing to upload/);
  });

  it("says a missing static dir does not exist", async () => {
    await expect(createBundle(path.join(dir, "nope"), path.join(os.tmpdir(), "vt-missing.tgz"))).rejects.toThrow(
      /does not exist/,
    );
  });
});
