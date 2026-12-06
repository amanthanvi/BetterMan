/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, expect, it, vi } from "vitest";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { MANIFEST_CONTENT_TYPE, MANIFEST_ORPHAN_MIN_AGE_MS } from "./_manifestStorage";
const modules = import.meta.glob("./**/*.ts");
afterEach(() => vi.useRealTimers());

it("sweeps aged unlinked manifest files, preserving references, in-flight uploads and other content", async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-28T00:00:00Z"));
  const t = convexTest(schema, modules);
  const files = await t.run(async (ctx) => ({
    orphan: await ctx.storage.store(new Blob(["orphan"], { type: MANIFEST_CONTENT_TYPE })),
    live: await ctx.storage.store(new Blob(["live"], { type: MANIFEST_CONTENT_TYPE })),
    page: await ctx.storage.store(new Blob(["page"], { type: "application/json" })),
  }));
  // convex-test 0.0.60 omits Blob.type from _storage metadata. Supply only
  // that missing metadata, as the real local backend does on storage.store().
  await t.run(async (ctx) => {
    for (const id of [files.orphan, files.live]) {
      await Reflect.apply(Reflect.get(ctx.db, "patch"), ctx.db, [id, { contentType: MANIFEST_CONTENT_TYPE }]);
    }
  });
  vi.setSystemTime(Date.now() + MANIFEST_ORPHAN_MIN_AGE_MS + 1);
  const young = await t.run((ctx) => ctx.storage.store(new Blob(["uploading"], { type: MANIFEST_CONTENT_TYPE })));
  await t.run(async (ctx) => {
    await Reflect.apply(Reflect.get(ctx.db, "patch"), ctx.db, [young, { contentType: MANIFEST_CONTENT_TYPE }]);
    const releaseId = await ctx.db.insert("datasetReleases", { datasetReleaseId: "live", locale: "en", distro: "debian", imageRef: "test", imageDigest: "test", ingestedAt: "now", pageCount: 0 });
    await ctx.db.insert("releaseManifests", { releaseId, storageId: files.live });
  });
  expect(await t.mutation(internal.maintenance.cleanupOrphanManifestFilesBatch, { cursor: null, dryRun: true }))
    .toMatchObject({ scanned: 4, orphans: 1, storageDeletes: 0,
      files: [{ storageId: files.orphan, size: 6, ageMs: expect.any(Number) }],
    });
  const preview = await t.mutation(internal.maintenance.cleanupOrphanManifestFilesBatch, { cursor: null, dryRun: true });
  expect(preview.files[0].ageMs).toBeGreaterThanOrEqual(MANIFEST_ORPHAN_MIN_AGE_MS);
  expect(await t.mutation(internal.maintenance.cleanupOrphanManifestFilesBatch, { cursor: null }))
    .toMatchObject({ orphans: 1, storageDeletes: 1, files: [] });
  expect(await t.run((ctx) => ctx.db.system.get(files.orphan))).toBeNull();
  for (const id of [files.live, files.page, young]) expect(await t.run((ctx) => ctx.db.system.get(id))).not.toBeNull();
});

it("serves a release manifest from a json row and from a storageId row", async () => {
  const t = convexTest(schema, modules);
  const manifest = { packages: [{ name: "bash", version: "5.2" }] };
  const seed = async (distro: "debian" | "ubuntu", shape: (ctx: Parameters<Parameters<typeof t.run>[0]>[0], releaseId: Id<"datasetReleases">) => Promise<unknown>) =>
    t.run(async (ctx) => {
      const releaseId = await ctx.db.insert("datasetReleases", { datasetReleaseId: distro, locale: "en", distro, imageRef: "test", imageDigest: "test", ingestedAt: "now", pageCount: 0, sealed: true });
      await ctx.db.insert("activeReleases", { releaseId, datasetReleaseId: distro, locale: "en", distro, stage: "prod", activatedAt: "then" });
      await shape(ctx, releaseId);
    });
  await seed("debian", (ctx, releaseId) => ctx.db.insert("releaseManifests", { releaseId, json: JSON.stringify(manifest) }));
  await seed("ubuntu", async (ctx, releaseId) => ctx.db.insert("releaseManifests", { releaseId, storageId: await ctx.storage.store(new Blob([JSON.stringify(manifest)], { type: MANIFEST_CONTENT_TYPE })) }));
  expect(await t.query(api.queries.listLicenses, { distro: "debian" }))
    .toMatchObject({ packageManifest: manifest, packageManifestUrl: null, packageManifestBytes: null });
  const stored = await t.query(api.queries.listLicenses, { distro: "ubuntu" });
  expect(stored).toMatchObject({ packageManifest: null, packageManifestBytes: JSON.stringify(manifest).length });
  expect(stored.packageManifestUrl).toEqual(expect.any(String));
});

it.each(['{"packages": [', "[1,2]", "42", '"s"', "null"])("returns a null manifest, without throwing, for a json row holding %s", async (json) => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    const releaseId = await ctx.db.insert("datasetReleases", { datasetReleaseId: "bad", locale: "en", distro: "debian", imageRef: "test", imageDigest: "test", ingestedAt: "now", pageCount: 0, sealed: true });
    await ctx.db.insert("activeReleases", { releaseId, datasetReleaseId: "bad", locale: "en", distro: "debian", stage: "prod", activatedAt: "then" });
    await ctx.db.insert("releaseManifests", { releaseId, json });
  });
  expect(await t.query(api.queries.listLicenses, { distro: "debian" }))
    .toMatchObject({ datasetReleaseId: "bad", packageManifest: null });
});
