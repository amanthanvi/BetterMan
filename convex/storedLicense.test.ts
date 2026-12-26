/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, it, vi } from "vitest";
import { internal, api } from "./_generated/api";
import { LICENSE_CONTENT_TYPE, MANIFEST_ORPHAN_MIN_AGE_MS } from "./_manifestStorage";
import schema from "./schema";
import { INGEST_CONTRACT } from "./ingestContract";

const modules = import.meta.glob("./**/*.ts");

it("preserves large license bytes, replay counts, failed-upload cleanup and release-owned storage", async () => {
  vi.stubEnv("CONVEX_INGEST_SECRET", "test-secret");
  vi.useFakeTimers();
  try {
    const t = convexTest(schema, modules);
    const { releaseId } = await t.mutation(internal.ingest.createRelease, {
      datasetReleaseId: "licenses", locale: "en", distro: "fedora", imageRef: "test", imageDigest: "test", ingestedAt: "now",
      pageCount: 0, aliasCount: 0, licenseCount: 1, sectionTotals: [],
      licensePackages: [{ name: "large", version: "1", hasLicenseText: true }],
    });
    const text = "copyright notice\n".repeat(280000);
    const upload = (packageName = "large") => t.fetch("/ingest/licenses", {
      method: "POST", headers: { authorization: "Bearer test-secret", "content-type": "application/json", "x-betterman-ingest-contract": String(INGEST_CONTRACT.schemaVersion) },
      body: JSON.stringify({ datasetReleaseId: "licenses", licenses: [{ packageName, licenseId: "pkg:large", licenseName: "large", licenseText: text, sourceUrl: null }] }),
    });
    const rejected = await upload("undeclared");
    expect(await rejected.json()).toMatchObject({ error: { code: "UNDECLARED_LICENSE_PACKAGE" } });
    expect(await t.run(ctx => ctx.db.system.query("_storage").collect())).toEqual([]);
    expect(await (await upload()).json()).toEqual({ inserted: 1, skipped: 0 });
    expect(await (await upload()).json()).toEqual({ inserted: 0, skipped: 1 });
    const license = await t.run(ctx => ctx.db.query("licenses").first());
    expect(license?.licenseText).toBe("");
    expect(await t.run(async ctx => (await ctx.storage.get(license!.storageId!))?.text())).toBe(JSON.stringify({ package: "large", licenseId: "pkg:large", licenseName: "large", text }));
    expect((await t.run(ctx => ctx.db.get(releaseId)))?.uploadedLicenseCount).toBe(1);
    expect((await t.run(ctx => ctx.db.system.query("_storage").collect())).length).toBe(1);
    expect(await t.run(ctx => ctx.db.query("storedLicenseFiles").take(2))).toMatchObject([
      { releaseId, storageId: license!.storageId! },
    ]);
    const pointer = await t.run(ctx => ctx.db.insert("activeReleases", { stage: "prod", locale: "en", distro: "fedora", releaseId, datasetReleaseId: "licenses", activatedAt: "now" }));
    expect(await t.query(api.queries.getLicense, { distro: "fedora", packageName: "large" })).toMatchObject({ text: "", textUrl: expect.any(String) });
    const orphan = await t.run(ctx => ctx.storage.store(new Blob(["orphan"], { type: LICENSE_CONTENT_TYPE })));
    await t.run(async ctx => {
      for (const id of [orphan, license!.storageId!]) await Reflect.apply(Reflect.get(ctx.db, "patch"), ctx.db, [id, { contentType: LICENSE_CONTENT_TYPE }]);
    });
    vi.setSystemTime(Date.now() + MANIFEST_ORPHAN_MIN_AGE_MS + 1);
    expect(await t.mutation(internal.maintenance.cleanupOrphanManifestFilesBatch, { cursor: null })).toMatchObject({ orphans: 1, storageDeletes: 1 });
    expect(await t.run(async ctx => (await ctx.storage.get(license!.storageId!)) !== null)).toBe(true);
    await t.run(ctx => ctx.db.delete(pointer));
    await t.mutation(internal.maintenance.deleteInactiveReleaseBatch, { datasetReleaseId: "licenses", confirmDatasetReleaseId: "licenses", maxDocs: 100 });
    expect(await t.run(async ctx => (await ctx.storage.get(license!.storageId!)) !== null)).toBe(false);
    expect(await t.run(ctx => ctx.db.query("storedLicenseFiles").take(1))).toEqual([]);
  } finally { vi.useRealTimers(); vi.unstubAllEnvs(); }
});

it("stores a full 100-notice request once when it is repeated after a lost response", async () => {
  vi.stubEnv("CONVEX_INGEST_SECRET", "test-secret");
  try {
    const t = convexTest(schema, modules);
    const names = Array.from({ length: 101 }, (_, i) => `p${String(i).padStart(3, "0")}`);
    const { releaseId } = await t.mutation(internal.ingest.createRelease, {
      datasetReleaseId: "full-batch", locale: "en", distro: "debian", imageRef: "test", imageDigest: "test", ingestedAt: "now",
      pageCount: 0, aliasCount: 0, licenseCount: 101, sectionTotals: [],
      licensePackages: names.map((name) => ({ name, version: "1", hasLicenseText: true })),
    });
    // One notice in the middle is large enough to be stored as a file.
    const text = (name: string) => name === "p050" ? "copyright notice\n".repeat(40_000) : `notice ${name}`;
    const upload = (packages: string[]) => t.fetch("/ingest/licenses", {
      method: "POST", headers: { authorization: "Bearer test-secret", "content-type": "application/json", "x-betterman-ingest-contract": String(INGEST_CONTRACT.schemaVersion) },
      body: JSON.stringify({ datasetReleaseId: "full-batch", licenses: packages.map((name) => ({ packageName: name, licenseId: `pkg:${name}`, licenseName: name, licenseText: text(name), sourceUrl: null })) }),
    });
    const state = () => t.run(async (ctx) => ({
      uploaded: (await ctx.db.get(releaseId))?.uploadedLicenseCount,
      licenses: (await ctx.db.query("licenses").withIndex("by_releaseId_and_packageName", (q) => q.eq("releaseId", releaseId)).take(200))
        .map((row) => [row.packageName, row.storageId ? "file" : row.licenseText]),
      files: (await ctx.db.system.query("_storage").take(10)).length,
    }));
    // An invalid notice anywhere rolls back the whole request, including its stored file.
    expect((await upload([...names.slice(0, 99), "undeclared"])).status).toBe(400);
    expect(await state()).toEqual({ uploaded: 0, licenses: [], files: 0 });
    const batch = names.slice(0, 100);
    expect(await (await upload(batch)).json()).toEqual({ inserted: 100, skipped: 0 });
    const stored = { uploaded: 100, licenses: batch.map((name) => [name, name === "p050" ? "file" : text(name)]), files: 1 };
    expect(await state()).toEqual(stored);
    expect(await (await upload(batch)).json()).toEqual({ inserted: 0, skipped: 100 });
    expect(await state()).toEqual(stored);
    // An older client sends ten at a time; the overlap is skipped, the rest is added.
    expect(await (await upload(names.slice(91))).json()).toEqual({ inserted: 1, skipped: 9 });
    expect((await state()).uploaded).toBe(101);
  } finally { vi.unstubAllEnvs(); }
});
