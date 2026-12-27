import type { Doc } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { optionKeys } from "./_optionFlags";

// Retain complete options: aliases never compete with other options for the cap.
const MAX_OPTIONS = 12;
// shortcut: sixteen candidates per flag bound recall; precompute cluster keys if broader coverage is needed.
const MAX_CANDIDATES = 16;
type Candidate = Doc<"flagSearchCandidates">["candidates"][number];

export function compareFlagCandidates(a: Candidate, b: Candidate, flags: string[]): number {
  const count = (c: Candidate) => flags.reduce((sum, flag) => sum + (c.usage.find(u => u.flag === flag)?.count ?? 0), 0);
  return count(b) - count(a) || b.popularityScore - a.popularityScore || a.name.localeCompare(b.name) || a.section.localeCompare(b.section);
}

async function verifiedOptions(ctx: MutationCtx, page: Doc<"manPages">) {
  const counts = new Map<string, number>();
  for (const u of page.verifiedFlagUsage ?? []) counts.set(u.flag, (counts.get(u.flag) ?? 0) + u.count);
  const byOption = new Map<string, { row: Doc<"manPageOptionFlags">; count: number }>();
  for (const [flag, count] of counts) {
    const row = await ctx.db.query("manPageOptionFlags").withIndex("by_pageId_and_flag", q => q.eq("pageId", page._id).eq("flag", flag)).first();
    if (!row) continue;
    const previous = byOption.get(row.anchorId);
    byOption.set(row.anchorId, { row, count: (previous?.count ?? 0) + count });
  }
  const options = new Map<string, { row: Doc<"manPageOptionFlags">; count: number }>();
  for (const option of [...byOption.values()].sort((a, b) => b.count - a.count || a.row.anchorId.localeCompare(b.row.anchorId)).slice(0, MAX_OPTIONS)) {
    for (const spelling of optionKeys(option.row.flags)) options.set(spelling, option);
  }
  return options;
}

/** Refresh one page's bounded verified-example candidates, including removed usage. */
export async function syncFlagCandidates(ctx: MutationCtx, page: Doc<"manPages">, previous = page, generation?: number) {
  const options = await verifiedOptions(ctx, page);
  const old = previous === page ? options : await verifiedOptions(ctx, previous);
  const usage = [...options].map(([flag, value]) => ({ flag, count: value.count }));
  for (const flag of new Set([...old.keys(), ...options.keys()])) {
    const existing = await ctx.db.query("flagSearchCandidates").withIndex("by_releaseId_and_generation_and_flag", q => q.eq("releaseId", page.releaseId).eq("generation", generation).eq("flag", flag)).unique();
    const candidates = (existing?.candidates ?? []).filter(c => c.pageId !== page._id);
    const option = options.get(flag);
    if (option && page.name.length <= 128 && page.section.length <= 16 && option.row.anchorId.length <= 256) candidates.push({
      pageId: page._id, name: page.name, section: page.section, title: page.title.slice(0, 256), description: page.description.slice(0, 512),
      popularityScore: page.popularityScore ?? 0, usage, flags: option.row.flags, anchorId: option.row.anchorId,
    });
    candidates.sort((a, b) => compareFlagCandidates(a, b, [flag]));
    const row = { releaseId: page.releaseId, generation, flag, candidates: candidates.slice(0, MAX_CANDIDATES) };
    if (!candidates.length) { if (existing) await ctx.db.delete(existing._id); }
    else if (existing) {
      // A new page below the cutoff leaves the same candidate objects in the same order.
      if (row.candidates.length === existing.candidates.length && row.candidates.every((c, i) => c === existing.candidates[i])) continue;
      await ctx.db.patch(existing._id, row);
    } else await ctx.db.insert("flagSearchCandidates", row);
  }
}
