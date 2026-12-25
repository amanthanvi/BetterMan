/// <reference types="vite/client" />
import { convexTest, type TestConvex } from "convex-test";
import { describe, expect, it } from "vitest";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const DERIVED = ["derivedSignatureCache", "derivedLegacySignatures", "manPageSymbols"] as const;
const TABLES = ["manPageContentBlobs", ...DERIVED] as const;
type Table = (typeof TABLES)[number];
type T = TestConvex<typeof schema>;

async function batch(t: T, table: Table, cursor: string | null, limit: number, dryRun: boolean) {
  if (table !== "manPageContentBlobs") return t.mutation(internal.maintenance.cleanupOrphanDerivedCachesBatch, { table, cursor, limit, dryRun });
  const result = await t.mutation(internal.maintenance.cleanupOrphanContentBlobsBatch, { cursor, limit, dryRun });
  return { ...result, deleted: result.blobDeletes, unknownSkipped: 0 };
}

async function sweep(t: T, table: Table, { limit, dryRun = false, cursor = null as string | null }: { limit: number; dryRun?: boolean; cursor?: string | null }) {
  const totals = { calls: 0, scanned: 0, orphans: 0, deleted: 0, unknownSkipped: 0 };
  for (;;) {
    const result = await batch(t, table, cursor, limit, dryRun);
    totals.calls++;
    for (const key of ["scanned", "orphans", "deleted", "unknownSkipped"] as const) totals[key] += result[key];
    if (result.isDone) return totals;
    cursor = result.continueCursor;
  }
}

const rowIds = (t: T, table: Table) => t.run(async (ctx) => (await ctx.db.query(table).collect()).map((row) => row._id as string));
const release = (ctx: MutationCtx, datasetReleaseId: string) => ctx.db.insert("datasetReleases", {
  datasetReleaseId, locale: "en", distro: "debian", imageRef: "test", imageDigest: "test", ingestedAt: "2026-12-01T00:00:00Z", pageCount: 0 });
const page = (ctx: MutationCtx, releaseId: Id<"datasetReleases">, name: string, extra: { contentSha256?: string; optionSignatureHash?: string; optionExtractorVersion?: number } = {}) =>
  ctx.db.insert("manPages", { releaseId, datasetReleaseId: "r", externalId: name, locale: "en", distro: "debian", name, section: "1", sitemapPage: 0,
    title: name, description: "d", sourcePath: name, contentSha256: `page-${name}`, hasParseWarnings: false, ...extra });
const input = (ctx: MutationCtx, releaseId: Id<"datasetReleases">, pageId: Id<"manPages">, signatureHash: string, optionsJson = "[]") =>
  ctx.db.insert("derivedPageInputs", { releaseId, pageId, name: "n", section: "1", contentSha256: "input", optionsJson, truncated: false, signatureHash, extractorVersion: 1, status: "ready" });
const provider = (ctx: MutationCtx, releaseId: Id<"datasetReleases">, blobId: Id<"manPageContentBlobs">) =>
  ctx.db.insert("manPageProviders", { releaseId, datasetReleaseId: "r", externalId: `p-${blobId}`, name: "p", section: "1", title: "p", description: "p",
    sourcePath: "p", sourcePackage: "p", contentSha256: "p", hasParseWarnings: false, blobId });
const cache = (ctx: MutationCtx, key: string, signatureHash = `hash-${key}`, contentSha256 = `source-${key}`, extractorVersion: number | null = 1, optionsJson = "[]") =>
  ctx.db.insert("derivedSignatureCache", { key, contentSha256, extractorVersion, signatureHash, optionsJson });
const symbol = (ctx: MutationCtx, releaseId: Id<"datasetReleases">, pageId: Id<"manPages">, term: string, description = "d") =>
  ctx.db.insert("manPageSymbols", { releaseId, pageId, name: "n", section: "1", title: "n", description, term, termNorm: term, anchorId: term, excerpt: "e", kind: "files" });

// The rules as they were when each row was checked alone, one lookup at a time.
// The sweeps may read in any order they like but must delete exactly these rows.
async function rowsToDelete(ctx: MutationCtx) {
  const doomed: Record<Table, string[]> = { manPageContentBlobs: [], derivedSignatureCache: [], derivedLegacySignatures: [], manPageSymbols: [] };
  const files: string[] = [];
  const blobs = await ctx.db.query("manPageContentBlobs").collect();
  const gone = new Set<string>();
  for (const blob of blobs) {
    if (await ctx.db.query("manPageContents").withIndex("by_blobId", (q) => q.eq("blobId", blob._id)).first()) continue;
    if (await ctx.db.query("manPageProviders").withIndex("by_blobId", (q) => q.eq("blobId", blob._id)).first()) continue;
    if ((await ctx.db.query("manPageContentBlobChunks").withIndex("by_blobId_and_kind_and_chunkIndex", (q) => q.eq("blobId", blob._id)).collect()).length > 100) continue;
    doomed.manPageContentBlobs.push(blob._id);
    gone.add(blob._id);
    if (blob.storageId && !blobs.some((other) => other.storageId === blob.storageId && !gone.has(other._id))) files.push(blob.storageId);
  }
  for (const row of await ctx.db.query("derivedSignatureCache").collect()) {
    if (await ctx.db.query("derivedPageInputs").withIndex("by_signatureHash", (q) => q.eq("signatureHash", row.signatureHash)).first()) continue;
    if (await ctx.db.query("manPages").withIndex("by_optionSignatureHash", (q) => q.eq("optionSignatureHash", row.signatureHash)).first()) continue;
    if (row.extractorVersion !== null && await ctx.db.query("manPages").withIndex("by_contentSha256_and_optionExtractorVersion", (q) => q.eq("contentSha256", row.contentSha256).eq("optionExtractorVersion", row.extractorVersion!)).first()) continue;
    doomed.derivedSignatureCache.push(row._id);
  }
  for (const row of await ctx.db.query("derivedLegacySignatures").collect()) {
    const key = /^options-v2:(blob|storage|content):(.+)$/.exec(row.sourceKey);
    const contents = await ctx.db.query("manPageContents").collect();
    if (key && !row.sourceKey.endsWith("not-an-id") && !contents.some((content) => key[2] === (key[1] === "blob" ? content.blobId : key[1] === "storage" ? content.storageId : content._id))) doomed.derivedLegacySignatures.push(row._id);
  }
  for (const row of await ctx.db.query("manPageSymbols").collect()) {
    if (await ctx.db.get(row.releaseId) && (await ctx.db.get(row.pageId))?.releaseId === row.releaseId) continue;
    doomed.manPageSymbols.push(row._id);
  }
  return { doomed, files };
}

// Every reference kind crossed with every awkward shape, in an order that mixes kept and orphaned rows on each page.
async function seedMixed(ctx: MutationCtx) {
  const live = await release(ctx, "live"), other = await release(ctx, "other"), pruned = await release(ctx, "pruned");
  const legacy = (sourceKey: string) => ctx.db.insert("derivedLegacySignatures", { sourceKey, optionsJson: "[]" });
  const removed: Array<Id<"manPages"> | Id<"manPageContents"> | Id<"datasetReleases">> = [pruned];
  for (let i = 0; i < 6; i++) {
    const kept = await page(ctx, live, `kept-${i}`, { optionSignatureHash: `by-page-${i}`, optionExtractorVersion: 1 });
    // A parse that never stored its signature still owns the row for its source and extractor version.
    await page(ctx, live, `versioned-${i}`, { contentSha256: `versioned-${i}`, optionExtractorVersion: 2 });
    const missing = await page(ctx, live, `missing-${i}`);
    const ofPruned = await page(ctx, pruned, `pruned-${i}`);
    removed.push(missing);

    await cache(ctx, `page-${i}`, `by-page-${i}`);
    await cache(ctx, `page-copy-${i}`, `by-page-${i}`, `other-source-${i}`, null);
    await input(ctx, live, kept, `by-input-${i}`);
    await cache(ctx, `input-${i}`, `by-input-${i}`);
    await cache(ctx, `orphan-${i}`, `shared-orphan-hash-${i % 2}`);
    await cache(ctx, `versioned-${i}`, `v-${i}`, `versioned-${i}`, 2);
    await cache(ctx, `wrong-version-${i}`, `w-${i}`, `versioned-${i}`, 3);
    await cache(ctx, `no-version-${i}`, `n-${i}`, `versioned-${i}`, null);

    const file = await ctx.storage.store(new Blob([`shared ${i}`]));
    const blob = (name: string, extra = {}) => ctx.db.insert("manPageContentBlobs", { contentSha256: `${name}-${i}`, ...extra });
    const inContent = await blob("content", { storageId: file });
    await blob("orphan-sharing-a-live-file", { storageId: file });
    const pair = await ctx.storage.store(new Blob([`pair ${i}`]));
    await blob("orphan-pair-a", { storageId: pair });
    const byProvider = await blob("provider");
    await blob("orphan-pair-b", { storageId: pair });
    const chunked = await blob("orphan-chunked"), oversized = i === 0 ? await blob("orphan-oversized", { storageId: await ctx.storage.store(new Blob(["big"])) }) : null;
    for (let chunkIndex = 0; chunkIndex < 3; chunkIndex++) await ctx.db.insert("manPageContentBlobChunks", { blobId: chunked, contentSha256: "c", kind: "docJson", chunkIndex, chunk: "c" });
    for (let chunkIndex = 0; oversized && chunkIndex < 101; chunkIndex++) await ctx.db.insert("manPageContentBlobChunks", { blobId: oversized, contentSha256: "c", kind: "docJson", chunkIndex, chunk: "c" });
    const content = await ctx.db.insert("manPageContents", { pageId: kept, blobId: inContent });
    await provider(ctx, live, byProvider);

    const direct = await ctx.storage.store(new Blob([`direct ${i}`]));
    await ctx.db.insert("manPageContents", { pageId: kept, storageId: direct });
    const goneContent = await ctx.db.insert("manPageContents", { pageId: missing });
    removed.push(goneContent);
    for (const key of [`blob:${inContent}`, `blob:${byProvider}`, `storage:${direct}`, `storage:${pair}`, `content:${content}`, `content:${goneContent}`,
      "blob:not-an-id", "storage:not-an-id", "content:not-an-id"]) await legacy(`options-v2:${key}`);
    await legacy(`options-v3:blob:${inContent}`);
    await legacy("future-format:keep");

    for (const term of ["a", "b"]) {
      await symbol(ctx, live, kept, `kept-${term}-${i}`);
      await symbol(ctx, live, missing, `missing-page-${term}-${i}`);
      await symbol(ctx, pruned, ofPruned, `missing-release-${term}-${i}`);
      await symbol(ctx, other, kept, `wrong-owner-${term}-${i}`);
    }
  }
  for (const id of removed) await ctx.db.delete(id);
}

describe("orphan sweeps", () => {
  // 8 and 100 are the sizes an older prune script asks for; 5000 is over every server maximum.
  it.each([1, 3, 8, 100, 5000])("delete exactly the unreferenced rows and files at limit %i, and preview them first", async (limit) => {
    const t = convexTest(schema, modules);
    await t.run(seedMixed);
    const { doomed, files } = await t.run(rowsToDelete);
    const stored = await t.run(async (ctx) => (await ctx.db.system.query("_storage").collect()).map((file) => file._id as string));
    for (const table of TABLES) {
      const before = await rowIds(t, table);
      expect(doomed[table].length).toBeGreaterThan(0);
      expect(doomed[table].length).toBeLessThan(before.length);
      const preview = await sweep(t, table, { limit, dryRun: true });
      expect(await rowIds(t, table)).toEqual(before);
      const oversized = table === "manPageContentBlobs" ? 1 : 0;
      expect(preview).toMatchObject({ scanned: before.length, orphans: doomed[table].length + oversized, deleted: 0 });
      const applied = await sweep(t, table, { limit });
      expect(applied).toMatchObject({ scanned: before.length, orphans: preview.orphans, deleted: doomed[table].length, unknownSkipped: preview.unknownSkipped });
      expect(await rowIds(t, table)).toEqual(before.filter((id) => !doomed[table].includes(id)));
      expect(await sweep(t, table, { limit })).toMatchObject({ orphans: oversized, deleted: 0 });
    }
    expect(await t.run(async (ctx) => (await ctx.db.system.query("_storage").collect()).map((file) => file._id as string)))
      .toEqual(stored.filter((id) => !files.includes(id)));
  });

  type Reference = [string, Table, (ctx: MutationCtx, i: number) => Promise<string>, (ctx: MutationCtx, id: string) => Promise<unknown>];
  const rowOf = async <K extends Table>(ctx: MutationCtx, _table: K, id: string) => (await ctx.db.get(id as Id<K>))!;
  const orphanCache = (ctx: MutationCtx, i: number) => cache(ctx, `row-${i}`);
  const orphanBlob = (ctx: MutationCtx, i: number) => ctx.db.insert("manPageContentBlobs", { contentSha256: `row-${i}` });
  const REFERENCES: Reference[] = [
    ["a page with its signature", "derivedSignatureCache", orphanCache, async (ctx, id) =>
      page(ctx, await release(ctx, "new"), "new", { optionSignatureHash: (await rowOf(ctx, "derivedSignatureCache", id)).signatureHash })],
    ["a derived input with its signature", "derivedSignatureCache", orphanCache, async (ctx, id) => {
      const releaseId = await release(ctx, "new");
      await input(ctx, releaseId, await page(ctx, releaseId, "new"), (await rowOf(ctx, "derivedSignatureCache", id)).signatureHash);
    }],
    ["a page with its source and extractor version", "derivedSignatureCache", orphanCache, async (ctx, id) => {
      const row = await rowOf(ctx, "derivedSignatureCache", id);
      await page(ctx, await release(ctx, "new"), "new", { contentSha256: row.contentSha256, optionExtractorVersion: row.extractorVersion! });
    }],
    ["a page's content", "manPageContentBlobs", orphanBlob, async (ctx, id) =>
      ctx.db.insert("manPageContents", { pageId: await page(ctx, await release(ctx, "new"), "new"), blobId: id as Id<"manPageContentBlobs"> })],
    ["an alternate provider", "manPageContentBlobs", orphanBlob, async (ctx, id) => provider(ctx, await release(ctx, "new"), id as Id<"manPageContentBlobs">)],
    ["content sharing the legacy blob", "derivedLegacySignatures", async (ctx, i) => ctx.db.insert("derivedLegacySignatures", { sourceKey: `options-v2:blob:${await orphanBlob(ctx, i)}`, optionsJson: "[]" }), async (ctx, id) =>
      ctx.db.insert("manPageContents", { pageId: await page(ctx, await release(ctx, "new"), "new"), blobId: (await rowOf(ctx, "derivedLegacySignatures", id)).sourceKey.split(":")[2] as Id<"manPageContentBlobs"> })],
    ["the owning page joining its release", "manPageSymbols", async (ctx, i) => symbol(ctx, await release(ctx, `mine-${i}`), await page(ctx, await release(ctx, `theirs-${i}`), `p-${i}`), `t-${i}`), async (ctx, id) => {
      const row = await rowOf(ctx, "manPageSymbols", id);
      await ctx.db.patch(row.pageId, { releaseId: row.releaseId });
    }],
  ];

  it.each(REFERENCES)("keep a row that gains %s between two batches (%s)", async (_name, table, orphan, refer) => {
    const t = convexTest(schema, modules);
    const ids = await t.run(async (ctx) => { const ids: string[] = []; for (let i = 0; i < 7; i++) ids.push(await orphan(ctx, i)); return ids; });
    // The preview counted all seven as orphans, and the first batch is already gone.
    expect(await sweep(t, table, { limit: 500, dryRun: true })).toMatchObject({ orphans: 7, deleted: 0 });
    const first = await batch(t, table, null, 2, false);
    expect(first).toMatchObject({ deleted: 2, isDone: false });
    await t.run((ctx) => refer(ctx, ids[4]));
    expect(await sweep(t, table, { limit: 500, cursor: first.continueCursor })).toMatchObject({ scanned: 5, deleted: 4 });
    expect(await rowIds(t, table)).toEqual([ids[4]]);
  });
});

describe("orphan sweep transactions", () => {
  // Half of what Convex allows one transaction to read: 16 MiB and 4,096 index ranges.
  const half = { bytesRead: 8 * 1024 * 1024, databaseQueries: 2048 };
  const seedRows = async (t: T, count: number, perTransaction: number, insert: (ctx: MutationCtx, i: number) => Promise<unknown>) => {
    for (let start = 0; start < count; start += perTransaction) await t.run(async (ctx) => { for (let i = start; i < Math.min(count, start + perTransaction); i++) await insert(ctx, i); });
  };

  it("stay within half the read limits on the largest signatures, kept by equally large inputs or not at all", async () => {
    const t = convexTest({ schema, modules, transactionLimits: half });
    const optionsJson = "x".repeat(700_000);
    const { releaseId, pageId } = await t.run(async (ctx) => { const releaseId = await release(ctx, "live"); return { releaseId, pageId: await page(ctx, releaseId, "p") }; });
    await seedRows(t, 18, 3, async (ctx, i) => { await cache(ctx, `${i}`, `h-${i}`, `s-${i}`, 1, optionsJson); if (i < 9) await input(ctx, releaseId, pageId, `h-${i}`, optionsJson); });
    expect(await sweep(t, "derivedSignatureCache", { limit: 500, dryRun: true })).toMatchObject({ scanned: 18, orphans: 9, deleted: 0 });
    expect(await sweep(t, "derivedSignatureCache", { limit: 500 })).toMatchObject({ scanned: 18, orphans: 9, deleted: 9 });
  });

  it("stay within half the read limits on the largest inline blobs and symbol rows", async () => {
    const t = convexTest({ schema, modules, transactionLimits: half });
    const live = await t.run((ctx) => release(ctx, "live"));
    const gone = await t.run(async (ctx) => { const id = await page(ctx, live, "gone"); await ctx.db.delete(id); return id; });
    await seedRows(t, 12, 4, (ctx, i) => ctx.db.insert("manPageContentBlobs", { contentSha256: `${i}`, docJson: "x".repeat(1_000_000) }));
    await seedRows(t, 12, 4, (ctx, i) => symbol(ctx, live, gone, `${i}`, "x".repeat(1_000_000)));
    for (const table of ["manPageContentBlobs", "manPageSymbols"] as const) expect(await sweep(t, table, { limit: 500 })).toMatchObject({ scanned: 12, orphans: 12, deleted: 12 });
  });

  // One row more than a full page.
  it.each([["derivedSignatureCache", 501], ["manPageSymbols", 501], ["manPageContentBlobs", 251]] as const)("finish a full page of small %s orphans in two calls within half the limits", async (table, count) => {
    const t = convexTest({ schema, modules, transactionLimits: half });
    const { live, gone } = await t.run(async (ctx) => { const live = await release(ctx, "live"), gone = await page(ctx, live, "gone"); await ctx.db.delete(gone); return { live, gone }; });
    await seedRows(t, count, 200, async (ctx, i) => {
      if (table === "derivedSignatureCache") await cache(ctx, `${i}`);
      else if (table === "manPageSymbols") await symbol(ctx, live, gone, `${i}`);
      else await ctx.db.insert("manPageContentBlobs", { contentSha256: `${i}` });
    });
    expect(await sweep(t, table, { limit: 500 })).toMatchObject({ calls: 2, scanned: count, orphans: count, deleted: count });
  });
});
