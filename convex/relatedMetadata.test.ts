/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { getFunctionName } from "convex/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import schema from "./schema";
import { resolveRelatedItems } from "./_relatedLinks";

const modules = import.meta.glob("./**/*.ts");
const releaseInput = (datasetReleaseId: string, pageCount = 0) => ({
  datasetReleaseId,
  locale: "en",
  distro: "debian" as const,
  imageRef: "test",
  imageDigest: "test",
  ingestedAt: "2026-09-07T00:00:00Z",
  packageManifest: null,
  pageCount, aliasCount: 0, licenseCount: 0,
  sectionTotals: pageCount ? [{ section: "1", total: pageCount }] : [],
  licensePackages: [],
});
const pageInput = (name: string) => ({
  externalId: name,
  name,
  section: "1",
  sitemapPage: 0,
  title: `${name}(1)`,
  description: `${name} description`,
  sourcePath: `/man/${name}.1`,
  sourcePackage: null,
  sourcePackageVersion: null,
  contentSha256: name,
  hasParseWarnings: false,
  doc: {},
  synopsis: null,
  options: null,
  seeAlso: null,
  searchText: "",
  snippetText: "",
  links: [],
});

async function seedPage(ctx: MutationCtx, releaseId: Id<"datasetReleases">, name: string) {
  return ctx.db.insert("manPages", {
    releaseId, datasetReleaseId: "fixture", externalId: name,
    locale: "en", distro: "debian", name, section: "1", sitemapPage: 0,
    title: `${name}(1)`, description: `${name} description`,
    sourcePath: `/man/${name}.1`, contentSha256: name, hasParseWarnings: false,
  });
}

afterEach(() => vi.useRealTimers());

describe("related metadata backfill", () => {
  it.each(["inline", "storage"])("hydrates forward references from %s ingestion after activation", async (storageMode) => {
    vi.useFakeTimers();
    const t = convexTest(schema, modules);
    const { releaseId } = await t.mutation(internal.ingest.createRelease, releaseInput("new", 2));
    const source = {
      ...pageInput("source"),
      links: [
        { toExternalId: "target", toName: "target", toSection: "1", linkType: "xref" as const },
        { toExternalId: null, toName: "missing", toSection: "1", linkType: "xref" as const },
      ],
    };
    if (storageMode === "inline") {
      await t.mutation(internal.ingest.insertPages, { datasetReleaseId: "new", pages: [source] });
    } else {
      const contentStorageId = await t.run((ctx) => ctx.storage.store(new Blob(["{}"], { type: "application/json" })));
      const { doc, synopsis, options, seeAlso, ...metadata } = source;
      void doc; void synopsis; void options; void seeAlso;
      await t.mutation(internal.ingest.insertStoredPages, {
        datasetReleaseId: "new", pages: [{ ...metadata, contentStorageId }],
      });
    }
    await t.mutation(internal.ingest.insertPages, { datasetReleaseId: "new", pages: [pageInput("target")] });
    expect(await t.mutation(internal.ingest.activateRelease, {
      datasetReleaseId: "new", stage: "prod", activatedAt: "2026-09-07T00:00:00Z",
    })).toMatchObject({ pending: true });
    await t.finishAllScheduledFunctions(() => vi.runAllTimers());
    expect(await t.mutation(internal.ingest.activateRelease, {
      datasetReleaseId: "new", stage: "prod", activatedAt: "2026-09-07T00:00:00Z",
    })).toMatchObject({ pending: false });
    const links = await t.run((ctx) => ctx.db.query("manPageLinks").withIndex("by_releaseId", (q) => q.eq("releaseId", releaseId)).take(10));
    expect(links[0]).toMatchObject({ toTitle: "target(1)", toDescription: "target description" });
    expect(links[1]).toMatchObject({ toMissing: true });
    expect(links[1]).not.toHaveProperty("toTitle");
    expect(await t.query(api.queries.getRelated, { distro: "debian", name: "source", section: "1" })).toEqual({
      items: [{ name: "target", section: "1", title: "target(1)", description: "target description" }],
      datasetReleaseId: "new",
    });
    expect(await t.query(api.queries.getRelated, { distro: "debian", name: "absent", section: "1" })).toBeNull();
    expect(await t.query(api.queries.getRelated, { distro: "debian", name: "absent", section: "1", reportRelease: true }))
      .toEqual({ items: [], found: false, datasetReleaseId: "new" });
    expect(await t.mutation(internal.related.backfillRelease, { datasetReleaseId: "new" })).toMatchObject({ updated: 0, isDone: true });
    const completed = await t.run((ctx) => ctx.db.get(releaseId));
    expect(completed?.relatedMetadataCompletedVersion).toBe(completed?.relatedMetadataVersion);
    // Once sealed, a missing reference cannot become a stale cached result.
    if (storageMode === "inline") {
      await expect(t.mutation(internal.ingest.insertPages, { datasetReleaseId: "new", pages: [pageInput("missing")] })).rejects.toThrow("RELEASE_SEALED");
    } else {
      const contentStorageId = await t.run((ctx) => ctx.storage.store(new Blob(["{}"], { type: "application/json" })));
      const { doc, synopsis, options, seeAlso, ...metadata } = pageInput("missing");
      void doc; void synopsis; void options; void seeAlso;
      await expect(t.mutation(internal.ingest.insertStoredPages, { datasetReleaseId: "new", pages: [{ ...metadata, contentStorageId }] })).rejects.toThrow("RELEASE_SEALED");
    }
    expect((await t.query(api.queries.getRelated, { distro: "debian", name: "source", section: "1" }))?.items.map((item) => item.name)).toEqual(["target"]);
    expect(await t.run((ctx) => ctx.db.get(releaseId))).toEqual(completed);
    expect(await t.mutation(internal.related.backfillActiveReleases, {})).toEqual({ scheduled: 0, skipped: 1, stopped: [] });
  });

  it("bounds batches and schedules the remainder", async () => {
    vi.useFakeTimers();
    const t = convexTest(schema, modules);
    const { releaseId } = await t.mutation(internal.ingest.createRelease, releaseInput("large"));
    await t.run(async (ctx) => {
      await ctx.db.patch(releaseId, { sealed: true });
      const sourceId = await seedPage(ctx, releaseId, "source");
      await seedPage(ctx, releaseId, "target");
      for (let index = 0; index < 1005; index += 1) {
        await ctx.db.insert("manPageLinks", {
          releaseId, fromPageId: sourceId, fromExternalId: "source",
          toName: "target", toSection: "1", linkType: "xref",
        });
      }
    });
    expect(await t.mutation(internal.related.backfillRelease, {
      datasetReleaseId: "large", cursor: "forged", version: Number.MAX_SAFE_INTEGER,
    })).toMatchObject({ processed: 500, updated: 500, isDone: false });
    expect((await t.run((ctx) => ctx.db.get(releaseId)))?.relatedMetadataBackfillCursor).toEqual(expect.any(String));
    expect((await t.run((ctx) => ctx.db.get(releaseId)))?.relatedMetadataCompletedVersion).toBeUndefined();
    await t.finishAllScheduledFunctions(() => vi.runAllTimers());
    const links = await t.run((ctx) => ctx.db.query("manPageLinks").withIndex("by_releaseId", (q) => q.eq("releaseId", releaseId)).take(1100));
    expect(links).toHaveLength(1005);
    expect(links.every((link) => link.toTitle === "target(1)" && link.toDescription === "target description")).toBe(true);
  });

  it("resolves every link of a batch while reading each distinct target once", async () => {
    vi.useFakeTimers();
    const t = convexTest(schema, modules);
    const { releaseId } = await t.mutation(internal.ingest.createRelease, releaseInput("mixed"));
    // [link fields, expected cached fields], repeated until the batch holds 400 links.
    const cases: Array<[Partial<Doc<"manPageLinks">>, Partial<Doc<"manPageLinks">>]> = [
      [{ toName: "target" }, { toTitle: "target(1)", toDescription: "target description" }],
      [{ toName: "target", toSection: "3" }, { toMissing: true }],
      [{ toName: "absent" }, { toMissing: true }],
      // Same characters, split differently between name and section.
      [{ toName: 'a","1', toSection: "x" }, { toMissing: true }],
      [{ toName: "a", toSection: '1","x' }, { toMissing: true }],
      // Half-filled rows are looked up; finished rows are left alone, even beside open links to the same target.
      [{ toName: "target", toTitle: "partial" }, { toTitle: "target(1)", toDescription: "target description" }],
      [{ toName: "target", toTitle: "kept", toDescription: "kept" }, { toTitle: "kept", toDescription: "kept" }],
      [{ toName: "target", toMissing: true }, { toMissing: true }],
    ];
    await t.run(async (ctx) => {
      await ctx.db.patch(releaseId, { sealed: true });
      const sourceId = await seedPage(ctx, releaseId, "source");
      await seedPage(ctx, releaseId, "target");
      for (let index = 0; index < 400; index += 1) {
        await ctx.db.insert("manPageLinks", {
          releaseId, fromPageId: sourceId, fromExternalId: "source", toName: "", toSection: "1", linkType: "xref",
          ...cases[index % cases.length][0],
        });
      }
    });
    const { result, lookups } = await t.run(async (ctx) => {
      const before = (await ctx.meta.getTransactionMetrics()).databaseQueries.used;
      const result = await ctx.runMutation(internal.related.backfillRelease, { datasetReleaseId: "mixed" });
      return { result, lookups: (await ctx.meta.getTransactionMetrics()).databaseQueries.used - before };
    });
    expect(result).toEqual({ processed: 400, updated: 300, isDone: true, continueCursor: null });
    // The release, the page of links, and five distinct targets.
    expect(lookups).toBe(7);
    const links = await t.run((ctx) => ctx.db.query("manPageLinks").withIndex("by_releaseId", (q) => q.eq("releaseId", releaseId)).take(500));
    expect(links.map(({ toTitle, toDescription, toMissing }) => ({ toTitle, toDescription, toMissing })))
      .toEqual(links.map((_, index) => cases[index % cases.length][1]));
  });

  it("waits for the target lookups of a full batch together", async () => {
    vi.useFakeTimers();
    const t = convexTest(schema, modules);
    const { releaseId } = await t.mutation(internal.ingest.createRelease, releaseInput("parallel"));
    await t.run(async (ctx) => {
      await ctx.db.patch(releaseId, { sealed: true });
      const sourceId = await seedPage(ctx, releaseId, "source");
      for (let index = 0; index < 500; index += 1) {
        await seedPage(ctx, releaseId, `target-${index}`);
        await ctx.db.insert("manPageLinks", {
          releaseId, fromPageId: sourceId, fromExternalId: "source",
          toName: `target-${index}`, toSection: "1", linkType: "xref",
        });
      }
    });
    // Count database calls in flight. The property is a getter, typed as a plain value so it can be spied on.
    const runtime = (globalThis as unknown as { Convex: { asyncSyscall: unknown } }).Convex;
    const original = Object.getOwnPropertyDescriptor(runtime, "asyncSyscall")!.get!;
    let waiting = 0;
    let peak = 0;
    const spy = vi.spyOn(runtime, "asyncSyscall", "get").mockImplementation(() => async (op: string, args: string): Promise<string> => {
      waiting += 1;
      peak = Math.max(peak, waiting);
      try {
        return await original.call(runtime)(op, args);
      } finally {
        waiting -= 1;
      }
    });
    try {
      expect(await t.mutation(internal.related.backfillRelease, { datasetReleaseId: "parallel" })).toMatchObject({ processed: 500, updated: 500 });
    } finally {
      spy.mockRestore();
    }
    expect(peak).toBe(500);
    const links = await t.run((ctx) => ctx.db.query("manPageLinks").withIndex("by_releaseId", (q) => q.eq("releaseId", releaseId)).take(501));
    expect(links.map((link) => link.toTitle)).toEqual(Array.from({ length: 500 }, (_, index) => `target-${index}(1)`));
  }, 15_000);

  it("runs queued pre-upgrade jobs while ignoring their old cursor and version", async () => {
    vi.useFakeTimers();
    const t = convexTest(schema, modules);
    const { releaseId } = await t.mutation(internal.ingest.createRelease, releaseInput("upgrade"));
    await t.run(async (ctx) => {
      const sourceId = await seedPage(ctx, releaseId, "source");
      await seedPage(ctx, releaseId, "target");
      await ctx.db.insert("manPageLinks", {
        releaseId, fromPageId: sourceId, fromExternalId: "source",
        toName: "target", toSection: "1", linkType: "xref",
      });
      const jobId = await ctx.scheduler.runAfter(0, internal.related.backfillRelease, {
        datasetReleaseId: "upgrade", cursor: "obsolete-cursor", version: 0,
      });
      await ctx.db.patch(releaseId, { sealed: true, relatedMetadataBackfillJobId: jobId });
    });
    await t.finishAllScheduledFunctions(() => vi.runAllTimers());
    expect(await t.run((ctx) => ctx.db.get(releaseId))).toMatchObject({ relatedMetadataCompletedVersion: 0 });
    const links = await t.run((ctx) => ctx.db.query("manPageLinks").take(2));
    expect(links).toMatchObject([{ toTitle: "target(1)", toDescription: "target description" }]);
  });

  it("refuses undeclared releases and never resolves links into another release", async () => {
    vi.useFakeTimers();
    const t = convexTest(schema, modules);
    const { releaseId } = await t.mutation(internal.ingest.createRelease, releaseInput("legacy", 2));
    const other = await t.mutation(internal.ingest.createRelease, releaseInput("other"));
    await t.run(async (ctx) => {
      await ctx.db.patch(releaseId, { manifestBasis: undefined, aliasCount: undefined, licenseCount: undefined });
      const sourceId = await seedPage(ctx, releaseId, "source");
      await seedPage(ctx, releaseId, "target");
      await seedPage(ctx, other.releaseId, "elsewhere");
      for (const toName of ["target", "elsewhere"]) {
        await ctx.db.insert("manPageLinks", {
          releaseId, fromPageId: sourceId, fromExternalId: "source", toName, toSection: "1", linkType: "see_also",
        });
      }
      await ctx.db.insert("activeReleases", {
        stage: "staging", locale: "en", distro: "debian", releaseId,
        datasetReleaseId: "legacy", activatedAt: "2026-09-07T00:00:00Z",
      });
    });
    await expect(t.mutation(internal.ingest.promoteActiveReleases, {
      fromStage: "staging", toStage: "prod", distros: ["debian"], activatedAt: "2026-09-07T00:00:00Z",
    })).rejects.toThrow("RELEASE_NOT_SEALED");
    await expect(t.mutation(internal.related.backfillActiveReleases, {})).rejects.toThrow("RELEASE_MANIFEST_UNDECLARED");
    expect((await t.run((ctx) => ctx.db.get(releaseId)))?.sealed).not.toBe(true);
    // A batch sealed by other means still resolves only inside its own release.
    await t.run((ctx) => ctx.db.patch(releaseId, { sealed: true }));
    await t.mutation(internal.related.backfillRelease, { datasetReleaseId: "legacy" });
    await t.finishAllScheduledFunctions(() => vi.runAllTimers());
    await expect(t.mutation(internal.ingest.promoteActiveReleases, {
      fromStage: "staging", toStage: "prod", distros: ["debian"], activatedAt: "2026-09-07T00:00:00Z",
    })).rejects.toThrow("RELEASE_MANIFEST_UNVERIFIED");
    const links = await t.run((ctx) => ctx.db.query("manPageLinks").withIndex("by_releaseId", (q) => q.eq("releaseId", releaseId)).take(10));
    expect(links[0]).toMatchObject({ toTitle: "target(1)" });
    expect(links[1]).toMatchObject({ toMissing: true });
    expect(links[1]).not.toHaveProperty("toTitle");
  });

  it("stops when a release was removed before its batch ran", async () => {
    const t = convexTest(schema, modules);
    expect(await t.mutation(internal.related.backfillRelease, { datasetReleaseId: "removed" })).toEqual({
      processed: 0, updated: 0, isDone: true, continueCursor: null,
    });
  });

  it("deduplicates active stages and skips completed releases on later deployments and activations", async () => {
    vi.useFakeTimers();
    const t = convexTest(schema, modules);
    const { releaseId } = await t.mutation(internal.ingest.createRelease, releaseInput("active", 1));
    await t.mutation(internal.ingest.insertPages, { datasetReleaseId: "active", pages: [pageInput("source")] });
    await t.run(async (ctx) => {
      for (const stage of ["staging", "prod"] as const) {
        await ctx.db.insert("activeReleases", {
          stage, locale: "en", distro: "debian", releaseId,
          datasetReleaseId: "active", activatedAt: "2026-09-07T00:00:00Z",
        });
      }
    });
    expect(await t.mutation(internal.related.backfillActiveReleases, {})).toEqual({ scheduled: 1, skipped: 0, stopped: [] });
    await t.finishAllScheduledFunctions(() => vi.runAllTimers());
    expect(await t.mutation(internal.related.backfillActiveReleases, {})).toEqual({ scheduled: 0, skipped: 1, stopped: [] });
    const before = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").take(100));
    await t.mutation(internal.ingest.activateRelease, {
      stage: "prod", datasetReleaseId: "active", activatedAt: "2026-09-07T01:00:00Z",
    });
    await t.mutation(internal.ingest.promoteActiveReleases, {
      fromStage: "staging", toStage: "prod", distros: ["debian"], activatedAt: "2026-09-07T01:00:00Z",
    });
    const after = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").take(100));
    const relatedFunction = getFunctionName(internal.related.backfillRelease);
    expect(after.filter((job) => job.name === relatedFunction))
      .toHaveLength(before.filter((job) => job.name === relatedFunction).length);
    expect(after.filter((job) => job.name === getFunctionName(internal.derived.runBatch))).toHaveLength(1);
  });

  it("rejects uploads between hydration batches while preserving duplicate replays", async () => {
    vi.useFakeTimers();
    const t = convexTest(schema, modules);
    const { releaseId } = await t.mutation(internal.ingest.createRelease, releaseInput("resumed"));
    await t.run(async (ctx) => {
      await ctx.db.patch(releaseId, { sealed: true });
      const sourceId = await seedPage(ctx, releaseId, "source");
      for (let index = 0; index < 505; index += 1) {
        await ctx.db.insert("manPageLinks", {
          releaseId, fromPageId: sourceId, fromExternalId: "source",
          toName: "later", toSection: "1", linkType: "xref",
        });
      }
    });
    expect(await t.mutation(internal.related.backfillRelease, { datasetReleaseId: "resumed" })).toMatchObject({ processed: 500, updated: 500, isDone: false });
    await expect(t.mutation(internal.ingest.insertPages, { datasetReleaseId: "resumed", pages: [pageInput("later")] })).rejects.toThrow("RELEASE_SEALED");
    await t.finishAllScheduledFunctions(() => vi.runAllTimers());
    const links = await t.run((ctx) => ctx.db.query("manPageLinks").withIndex("by_releaseId", (q) => q.eq("releaseId", releaseId)).take(600));
    expect(links).toHaveLength(505);
    expect(links.every((link) => link.toMissing === true && link.toTitle === undefined)).toBe(true);
    const release = await t.run((ctx) => ctx.db.get(releaseId));
    expect(release?.relatedMetadataCompletedVersion).toBe(release?.relatedMetadataVersion ?? 0);
    // Replaying already-uploaded pages neither changes metadata nor invalidates completion.
    expect(await t.mutation(internal.ingest.insertPages, { datasetReleaseId: "resumed", pages: [pageInput("source")] })).toEqual({ inserted: 0, skipped: 1 });
    expect(await t.run((ctx) => ctx.db.get(releaseId))).toEqual(release);
  });
});

describe("active metadata readiness", () => {
  it("reports pending and sealed completion without scheduling work itself", async () => {
    vi.useFakeTimers();
    const t = convexTest(schema, modules);
    const { releaseId } = await t.mutation(internal.ingest.createRelease, releaseInput("readiness", 1));
    await t.mutation(internal.ingest.insertPages, { datasetReleaseId: "readiness", pages: [pageInput("source")] });
    await t.run(async (ctx) => {
      for (const stage of ["staging", "prod"] as const) {
        await ctx.db.insert("activeReleases", {
          stage, locale: "en", distro: "debian", releaseId,
          datasetReleaseId: "readiness", activatedAt: "2026-09-07T00:00:00Z",
        });
      }
    });
    const pending = {
      complete: false,
      releases: ["staging", "prod"].map((stage) => ({
        datasetReleaseId: "readiness", stage, distro: "debian",
        currentVersion: 1, completedVersion: null, sealed: false, complete: false, manifestVerified: false, manifestError: null, backfillStopped: false,
      })),
    };
    expect(await t.query(internal.related.activeMetadataStatus, {})).toEqual(pending);
    expect(await t.run((ctx) => ctx.db.system.query("_scheduled_functions").take(1))).toEqual([]);
    await expect(t.mutation(internal.related.backfillRelease, { datasetReleaseId: "readiness" })).rejects.toThrow("RELEASE_NOT_SEALED");
    await t.mutation(internal.related.backfillActiveReleases, {});
    await t.finishAllScheduledFunctions(() => vi.runAllTimers());
    expect(await t.query(internal.related.activeMetadataStatus, {})).toEqual({
      complete: true,
      releases: pending.releases.map((release) => ({ ...release, completedVersion: 1, sealed: true, complete: true, manifestVerified: true })),
    });
    await expect(t.mutation(internal.ingest.insertPages, { datasetReleaseId: "readiness", pages: [pageInput("new")] })).rejects.toThrow("RELEASE_SEALED");
    const before = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").take(100));
    expect(await t.query(internal.related.activeMetadataStatus, {})).toEqual({
      complete: true,
      releases: pending.releases.map((release) => ({ ...release, completedVersion: 1, sealed: true, complete: true, manifestVerified: true })),
    });
    expect(await t.run((ctx) => ctx.db.system.query("_scheduled_functions").take(100))).toEqual(before);
  });

  it("reports a missing release as incomplete", async () => {
    const t = convexTest(schema, modules);
    const { releaseId } = await t.mutation(internal.ingest.createRelease, releaseInput("missing"));
    await t.run(async (ctx) => {
      await ctx.db.insert("activeReleases", {
        stage: "prod", locale: "en", distro: "debian", releaseId,
        datasetReleaseId: "missing", activatedAt: "2026-09-07T00:00:00Z",
      });
      await ctx.db.delete(releaseId);
    });
    expect(await t.query(internal.related.activeMetadataStatus, {})).toEqual({
      complete: false,
      releases: [{
        datasetReleaseId: "missing", stage: "prod", distro: "debian",
        currentVersion: null, completedVersion: null, sealed: false, complete: false, manifestVerified: false, manifestError: null, backfillStopped: false,
      }],
    });
  });

  it("does not declare an empty dataset ready", async () => {
    const t = convexTest(schema, modules);
    expect(await t.query(internal.related.activeMetadataStatus, {})).toEqual({ complete: false, releases: [] });
  });

  it("fails closed on duplicate active pointers", async () => {
    const t = convexTest(schema, modules);
    const { releaseId } = await t.mutation(internal.ingest.createRelease, releaseInput("duplicate"));
    await t.run(async (ctx) => {
      await ctx.db.patch(releaseId, { relatedMetadataCompletedVersion: 0 });
      for (let index = 0; index < 2; index += 1) {
        await ctx.db.insert("activeReleases", {
          stage: "prod", locale: "en", distro: "debian", releaseId,
          datasetReleaseId: "duplicate", activatedAt: "2026-09-07T00:00:00Z",
        });
      }
    });
    await expect(t.query(internal.related.activeMetadataStatus, {})).rejects.toThrow();
    await expect(t.mutation(internal.related.backfillActiveReleases, {})).rejects.toThrow();
    expect((await t.run((ctx) => ctx.db.get(releaseId)))?.sealed).not.toBe(true);
  });
});

it("skips links cached as missing without looking up their target", async () => {
  const lookup = vi.fn(async () => null);
  const missing = { toName: "missing", toSection: "1", toMissing: true };
  const cached = { toName: "target", toSection: "1", toTitle: "target(1)", toDescription: "target description" };
  expect(await resolveRelatedItems([missing, cached], lookup, 50)).toEqual([
    { name: "target", section: "1", title: "target(1)", description: "target description" },
  ]);
  expect(lookup).not.toHaveBeenCalled();
});

it("resumes a canceled backfill from its durable cursor", async () => {
  vi.useFakeTimers();
  const t = convexTest(schema, modules);
  const { releaseId } = await t.mutation(internal.ingest.createRelease, releaseInput("canceled"));
  await t.run(async (ctx) => {
    await ctx.db.patch(releaseId, { sealed: true });
    const sourceId = await seedPage(ctx, releaseId, "source");
    for (let i = 0; i < 510; i++) await ctx.db.insert("manPageLinks", {
      releaseId, fromPageId: sourceId, fromExternalId: "source", toName: "absent", toSection: "1", linkType: "xref",
    });
  });
  expect(await t.mutation(internal.related.backfillRelease, { datasetReleaseId: "canceled" }))
    .toMatchObject({ processed: 500, isDone: false });
  const before = await t.run((ctx) => ctx.db.get(releaseId));
  await t.run(async (ctx) => {
    await ctx.scheduler.cancel(before!.relatedMetadataBackfillJobId!);
    const { scheduleRelatedMetadataBackfill } = await import("./related");
    expect(await scheduleRelatedMetadataBackfill(ctx, (await ctx.db.get(releaseId))!)).toBe(true);
    expect((await ctx.db.get(releaseId))?.relatedMetadataBackfillCursor).toBe(before!.relatedMetadataBackfillCursor);
  });
  await t.finishAllScheduledFunctions(() => vi.runAllTimers());
  const after = await t.run((ctx) => ctx.db.get(releaseId));
  expect(after?.relatedMetadataCompletedVersion).toBe(after?.relatedMetadataVersion ?? 0);
});
