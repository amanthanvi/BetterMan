/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { describe, expect, it } from "vitest";
import { internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
type State = "draft" | "sealed" | "staging" | "prod" | "pruning";

async function seed(state: State) {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const releaseId = await ctx.db.insert("datasetReleases", {
      datasetReleaseId: "maintenance", locale: "en", distro: "debian",
      imageRef: "test", imageDigest: "test", ingestedAt: "2026-09-07T00:00:00Z", pageCount: 2,
      ...(state === "sealed" ? { sealed: true } : {}),
      ...(state === "pruning" ? { pruning: true } : {}),
    });
    if (state === "staging" || state === "prod") {
      await ctx.db.insert("activeReleases", {
        releaseId, datasetReleaseId: "maintenance", locale: "en", distro: "debian",
        stage: state, activatedAt: "2026-09-07T00:00:00Z",
      });
    }
    const pages = [];
    for (const name of ["source", "duplicate"]) {
      const pageId = await ctx.db.insert("manPages", {
        releaseId, datasetReleaseId: "maintenance", externalId: name,
        locale: "en", distro: "debian", name, section: "1", sitemapPage: 0,
        title: name, description: "description", sourcePath: `${name}.1`,
        contentSha256: "same-hash", hasParseWarnings: false,
      });
      const contentId = await ctx.db.insert("manPageContents", { pageId, docJson: '{"text":"original"}' });
      const searchId = await ctx.db.insert("manPageSearchDocuments", {
        pageId, releaseId, datasetReleaseId: "maintenance", name, nameNorm: name,
        section: "1", title: name, description: "description", descNorm: "description",
        searchText: "old body ".repeat(1000), snippetText: "original snippet ".repeat(1000),
      });
      pages.push({ pageId, contentId, searchId });
    }
    return { releaseId, pages };
  });
  return { t, ...ids };
}

describe("maintenance release integrity", () => {
  it("preserves shared active content while deleting only unreferenced blobs", async () => {
    const { t, pages } = await seed("prod");
    const { sharedId, orphanId } = await t.run(async (ctx) => {
      const sharedId = await ctx.db.insert("manPageContentBlobs", { contentSha256: "same-hash", docJson: "keep" });
      for (const page of pages) await ctx.db.patch(page.contentId, { blobId: sharedId });
      const orphanId = await ctx.db.insert("manPageContentBlobs", { contentSha256: "orphan" });
      for (const blobId of [sharedId, orphanId]) {
        await ctx.db.insert("manPageContentBlobChunks", {
          blobId, contentSha256: blobId === sharedId ? "same-hash" : "orphan",
          kind: "docJson", chunkIndex: 0, chunk: "payload",
        });
      }
      return { sharedId, orphanId };
    });
    expect(await t.mutation(internal.maintenance.cleanupOrphanContentBlobsBatch, { cursor: null, dryRun: true }))
      .toMatchObject({ orphans: 1, blobDeletes: 0, chunkDeletes: 0 });
    expect(await t.run((ctx) => ctx.db.get(orphanId))).not.toBeNull();
    expect(await t.mutation(internal.maintenance.cleanupOrphanContentBlobsBatch, { cursor: null }))
      .toMatchObject({ orphans: 1, blobDeletes: 1, chunkDeletes: 1 });
    expect(await t.run((ctx) => ctx.db.get(orphanId))).toBeNull();
    expect(await t.run((ctx) => ctx.db.get(sharedId))).toMatchObject({ docJson: "keep" });
    expect(await t.run((ctx) => ctx.db.query("manPageContentBlobChunks")
      .withIndex("by_blobId_and_kind_and_chunkIndex", (q) => q.eq("blobId", sharedId)).take(2)))
      .toMatchObject([{ chunk: "payload" }]);
  });

  it("deletes an orphan blob's stored file only when no other blob shares it", async () => {
    const { t, pages } = await seed("prod");
    const { sharedFile, soleFile, keptBlob } = await t.run(async (ctx) => {
      const sharedFile = await ctx.storage.store(new Blob(["shared"]));
      const soleFile = await ctx.storage.store(new Blob(["sole"]));
      const keptBlob = await ctx.db.insert("manPageContentBlobs", { contentSha256: "a", contentDigest: "digest-a", storageId: sharedFile });
      await ctx.db.patch(pages[0].contentId, { blobId: keptBlob });
      await ctx.db.insert("manPageContentBlobs", { contentSha256: "a", storageId: sharedFile });
      await ctx.db.insert("manPageContentBlobs", { contentSha256: "b", contentDigest: "digest-b", storageId: soleFile });
      return { sharedFile, soleFile, keptBlob };
    });
    expect(await t.mutation(internal.maintenance.cleanupOrphanContentBlobsBatch, { cursor: null, dryRun: true }))
      .toMatchObject({ orphans: 2, blobDeletes: 0, storageDeletes: 0 });
    expect(await t.run(async (ctx) => (await ctx.storage.get(soleFile)) !== null)).toBe(true);
    expect(await t.mutation(internal.maintenance.cleanupOrphanContentBlobsBatch, { cursor: null }))
      .toMatchObject({ orphans: 2, blobDeletes: 2, storageDeletes: 1 });
    expect(await t.run(async (ctx) => (await ctx.storage.get(soleFile)) !== null)).toBe(false);
    expect(await t.run(async (ctx) => (await ctx.storage.get(sharedFile))?.text())).toBe("shared");
    expect(await t.run((ctx) => ctx.db.get(keptBlob))).toMatchObject({ storageId: sharedFile });
  });

  it("leaves oversized orphan blobs intact so later references cannot see partial content", async () => {
    const { t, pages } = await seed("draft");
    const blobId = await t.run(async (ctx) => {
      const blobId = await ctx.db.insert("manPageContentBlobs", { contentSha256: "large" });
      for (let chunkIndex = 0; chunkIndex < 101; chunkIndex += 1) {
        await ctx.db.insert("manPageContentBlobChunks", {
          blobId, contentSha256: "large", kind: "docJson", chunkIndex, chunk: `part-${chunkIndex}`,
        });
      }
      return blobId;
    });
    expect(await t.mutation(internal.maintenance.cleanupOrphanContentBlobsBatch, { cursor: null, limit: 1 }))
      .toMatchObject({ oversizedSkipped: 1, blobDeletes: 0, chunkDeletes: 0 });
    await t.run((ctx) => ctx.db.patch(pages[0].contentId, { blobId }));
    expect(await t.mutation(internal.maintenance.cleanupOrphanContentBlobsBatch, { cursor: null, limit: 1 }))
      .toMatchObject({ orphans: 0, blobDeletes: 0, chunkDeletes: 0 });
    expect(await t.run((ctx) => ctx.db.query("manPageContentBlobChunks")
      .withIndex("by_blobId_and_kind_and_chunkIndex", (q) => q.eq("blobId", blobId)).take(102)))
      .toHaveLength(101);
  });
});

describe("derived cache cleanup", () => {
  it("retains shared input and page-metadata signatures, then cleans them after their release is pruned", async () => {
    const { t, releaseId, pages } = await seed("draft");
    const ids = await t.run(async (ctx) => {
      await ctx.db.patch(pages[0].pageId, { optionSignatureHash: "metadata-kept", optionExtractorVersion: 1 });
      await ctx.db.insert("derivedPageInputs", { releaseId, pageId: pages[1].pageId,
        name: "duplicate", section: "1", contentSha256: "same-hash", optionsJson: "[]", truncated: false,
        signatureHash: "input-kept", extractorVersion: 1, status: "ready" });
      const ids = [];
      for (const signatureHash of ["metadata-kept", "input-kept", "orphan", "source-version-kept"]) ids.push(await ctx.db.insert("derivedSignatureCache", {
        key: `hash:1:${signatureHash}`, contentSha256: signatureHash === "source-version-kept" ? "same-hash" : "hash", extractorVersion: 1, signatureHash, optionsJson: "[]",
      }));
      return ids;
    });
    const args = { table: "derivedSignatureCache" as const, cursor: null, limit: 1000 };
    expect(await t.mutation(internal.maintenance.cleanupOrphanDerivedCachesBatch, { ...args, dryRun: true }))
      .toMatchObject({ limit: 500, scanned: 4, orphans: 1, deleted: 0 });
    expect(await t.run((ctx) => ctx.db.get(ids[2]))).not.toBeNull();
    expect(await t.mutation(internal.maintenance.cleanupOrphanDerivedCachesBatch, args)).toMatchObject({ orphans: 1, deleted: 1 });
    expect(await t.run((ctx) => Promise.all(ids.slice(0, 2).map((id) => ctx.db.get(id))))).not.toContain(null);
    expect(await t.mutation(internal.maintenance.deleteInactiveReleaseBatch, { datasetReleaseId: "maintenance", confirmDatasetReleaseId: "maintenance", maxDocs: 200 })).toMatchObject({ deletedRelease: true });
    expect(await t.mutation(internal.maintenance.cleanupOrphanDerivedCachesBatch, args)).toMatchObject({ scanned: 3, orphans: 3, deleted: 3 });
  });

  it("preserves shared legacy blobs across releases and deletes only identities with no source references", async () => {
    const { t, pages } = await seed("draft");
    const ids = await t.run(async (ctx) => {
      const second = await ctx.db.insert("datasetReleases", { datasetReleaseId: "other", locale: "en", distro: "ubuntu", imageRef: "test", imageDigest: "test", ingestedAt: "2026-09-07", pageCount: 1 });
      const pageId = await ctx.db.insert("manPages", { releaseId: second, datasetReleaseId: "other", externalId: "other", locale: "en", distro: "ubuntu", name: "other", section: "1", sitemapPage: 0, title: "other", description: "other", sourcePath: "other.1", contentSha256: "same-hash", hasParseWarnings: false });
      const shared = await ctx.db.insert("manPageContentBlobs", { contentSha256: "same-hash", optionsJson: "[]" });
      await ctx.db.patch(pages[0].contentId, { blobId: shared });
      const contentId = await ctx.db.insert("manPageContents", { pageId, blobId: shared });
      const legacy = await ctx.db.insert("derivedLegacySignatures", { sourceKey: `options-v2:blob:${shared}`, optionsJson: "[]" });
      const oldContent = await ctx.db.insert("derivedLegacySignatures", { sourceKey: `options-v2:content:${pages[1].contentId}`, optionsJson: "[]" });
      const unknown = await ctx.db.insert("derivedLegacySignatures", { sourceKey: "future-format:keep", optionsJson: "[]" });
      const storageId = await ctx.storage.store(new Blob(["payload"]));
      const directContent = await ctx.db.insert("manPageContents", { pageId, storageId });
      const storageCache = await ctx.db.insert("derivedLegacySignatures", { sourceKey: `options-v2:storage:${storageId}`, optionsJson: "[]" });
      return { legacy, oldContent, unknown, storageCache, contentId, directContent };
    });
    await t.mutation(internal.maintenance.deleteInactiveReleaseBatch, { datasetReleaseId: "maintenance", confirmDatasetReleaseId: "maintenance", maxDocs: 200 });
    const args = { table: "derivedLegacySignatures" as const, cursor: null };
    expect(await t.mutation(internal.maintenance.cleanupOrphanDerivedCachesBatch, { ...args, dryRun: true }))
      .toMatchObject({ scanned: 4, orphans: 1, deleted: 0, unknownSkipped: 1 });
    expect(await t.mutation(internal.maintenance.cleanupOrphanDerivedCachesBatch, args)).toMatchObject({ orphans: 1, deleted: 1, unknownSkipped: 1 });
    expect(await t.run((ctx) => ctx.db.get(ids.oldContent))).toBeNull();
    expect(await t.run((ctx) => ctx.db.get(ids.legacy))).not.toBeNull();
    expect(await t.run((ctx) => ctx.db.get(ids.storageCache))).not.toBeNull();
    await t.run(async (ctx) => { await ctx.db.delete(ids.contentId); await ctx.db.delete(ids.directContent); });
    expect(await t.mutation(internal.maintenance.cleanupOrphanDerivedCachesBatch, args)).toMatchObject({ orphans: 2, deleted: 2, unknownSkipped: 1 });
    expect(await t.run((ctx) => ctx.db.get(ids.unknown))).not.toBeNull();
  });
});

it("sweeps orphan symbols in bounded batches while retaining live production ownership", async () => {
  const {t, releaseId, pages} = await seed("prod");
  const ids = await t.run(async ctx => {
    const missingRelease = await ctx.db.insert("datasetReleases", {datasetReleaseId:"gone",locale:"en",distro:"ubuntu",imageRef:"test",imageDigest:"test",ingestedAt:"now",pageCount:0});
    const symbol = (owner: typeof releaseId, pageId: typeof pages[number]['pageId'], term: string) => ctx.db.insert("manPageSymbols", {releaseId:owner,pageId,name:"source",section:"1",title:"source",description:"source",term,termNorm:term,anchorId:term,excerpt:"definition",kind:"environment"});
    const live=await symbol(releaseId,pages[0].pageId,"live");
    const missingPage=await symbol(releaseId,pages[1].pageId,"missing-page");
    const gone=await symbol(missingRelease,pages[0].pageId,"missing-release");
    await ctx.db.delete(pages[1].pageId);
    await ctx.db.delete(missingRelease);
    return {live,missingPage,gone};
  });
  const args={table:"manPageSymbols" as const,cursor:null,limit:1000};
  expect(await t.mutation(internal.maintenance.cleanupOrphanDerivedCachesBatch,{...args,dryRun:true})).toMatchObject({limit:500,scanned:3,orphans:2,deleted:0});
  expect(await t.run(ctx=>ctx.db.get(ids.gone))).not.toBeNull();
  expect(await t.mutation(internal.maintenance.cleanupOrphanDerivedCachesBatch,args)).toMatchObject({scanned:3,orphans:2,deleted:2});
  expect(await t.run(ctx=>ctx.db.get(ids.live))).not.toBeNull();
  expect(await t.run(ctx=>ctx.db.get(ids.missingPage))).toBeNull();
  expect(await t.run(ctx=>ctx.db.get(ids.gone))).toBeNull();
});
