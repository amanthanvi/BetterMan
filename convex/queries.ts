import { readProviderPackages } from "./_providers";
import { compareFlagCandidates } from "./_flagSearch";
import { pageIsIndexable, sitemapPageCount } from "./_indexPolicy";
import { v } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import { MAX_MANIFEST_SECTIONS } from "./_releaseManifest";
import { resolveRelatedItems } from "./_relatedLinks";
import { flagTakesArgument, parseOptionQuery } from "./_optionFlags";
import { symbolInput } from './_symbols';
import { briefFromRecord } from "./_generatedLayer";
import { nameEditDistance } from "./_searchTypos";
import { query, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { distroValidator, publicStageCompatibilityValidator } from "./schema";
import { DEFAULT_LOCALE, isContentLocale } from "./_locales";
import {
  deterministicSnippet,
  DISTRO_ORDER,
  DISTROS,
  type Distro,
  normalizeName,
  parseJsonObject,
  normalizeSection,
  prefixUpperBound,
  PUBLIC_DATASET_STAGE,
  sectionLabel,
  sectionSortKey,
} from "./lib";
import {
  activePointer,
  activeRelease,
  pageByNameAndSection,
  requireActiveRelease,
  resolvePageByName,
} from "./_releaseLookups";

const SITEMAP_URLS_PER_FILE = 10_000;
const MAX_SEARCH_LIMIT = 50;
const MAX_SEARCH_OFFSET = 200;
const MAX_SECTION_LIMIT = 500;
const MAX_LEGACY_SECTION_SCAN = 5_000;
const SITEMAP_CHUNK_ITEMS = 5_000;
const MAX_RELATED = 50;
const MAX_DESCRIPTION_HITS = 24;
// Curated task vocabulary only: keep command names, flags and explain input literal.
const TASK_SYNONYMS = new Map([["tarball", "tar archive"], ["tarballs", "tar archive"]]);
const SEARCH_STOP_WORDS = new Set("a an and are as at be by can do does for from how i in is it of on or the to what when where which with".split(" "));

function taskExpansion(word: string, prefixWord?: string): string | undefined {
  return TASK_SYNONYMS.get(word) ?? (word === prefixWord && word.length >= 4
    ? [...TASK_SYNONYMS].find(([synonym]) => synonym.startsWith(word))?.[1] : undefined);
}

function wordOverlap(words: string[], queryWords: string[], prefixWord?: string): number {
  return queryWords.reduce((score, word) => score + (words.includes(word) ? 1 :
    word === prefixWord && word.length >= 4 && words.some(candidate => candidate.startsWith(word)) ? 0.5 : 0), 0);
}

function boundedInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(Math.floor(value), max));
}

async function searchDocsByNamePrefix(
  ctx: QueryCtx,
  args: {
    releaseId: Id<"datasetReleases">;
    section: string | null;
    prefix: string;
    takeCount: number;
  },
): Promise<Array<Doc<"manPageSearchDocuments">>> {
  const upper = prefixUpperBound(args.prefix);
  if (args.section !== null) {
    const section = args.section;
    return await ctx.db
      .query("manPageSearchDocuments")
      .withIndex("by_releaseId_and_section_and_nameNorm", (q) =>
        q
          .eq("releaseId", args.releaseId)
          .eq("section", section)
          .gte("nameNorm", args.prefix)
          .lt("nameNorm", upper),
      )
      .take(args.takeCount);
  }
  return await ctx.db
    .query("manPageSearchDocuments")
    .withIndex("by_releaseId_and_nameNorm", (q) =>
      q.eq("releaseId", args.releaseId).gte("nameNorm", args.prefix).lt("nameNorm", upper),
    )
    .take(args.takeCount);
}

export const getInfo = query({
  args: {
    stage: publicStageCompatibilityValidator,
    distro: distroValidator,
    // A content language (#395): adds `translation`, that language's release (null without one).
    locale: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    // English always; with a translated `locale` (#395) the language's release
    // too, so a translated page view costs this one call.
    const locale = args.locale ?? DEFAULT_LOCALE;
    const translation = locale !== DEFAULT_LOCALE && isContentLocale(locale)
      ? { translation: { locale, datasetReleaseId: (await activePointer(ctx, { stage: PUBLIC_DATASET_STAGE, distro: args.distro, locale }))?.datasetReleaseId ?? null } }
      : {};
    const release = await activeRelease(ctx, { stage: PUBLIC_DATASET_STAGE, distro: args.distro });
    if (!release) {
      return {
        ...translation,
        datasetReleaseId: "uninitialized",
        locale: DEFAULT_LOCALE,
        distro: args.distro,
        pageCount: 0,
        lastUpdated: new Date().toISOString(),
      };
    }

    return {
      ...translation,
      datasetReleaseId: release.datasetReleaseId,
      locale: release.locale,
      distro: release.distro,
      pageCount: release.pageCount,
      lastUpdated: release.ingestedAt,
    };
  },
});

export const listSections = query({
  args: {
    stage: publicStageCompatibilityValidator,
    distro: distroValidator,
  },
  handler: async (ctx, args) => {
    const release = await requireActiveRelease(ctx, {
      stage: PUBLIC_DATASET_STAGE,
      distro: args.distro,
    });
    const stats = await ctx.db
      .query("releaseSectionStats")
      .withIndex("by_releaseId_and_section", (q) => q.eq("releaseId", release._id))
      .take(MAX_MANIFEST_SECTIONS + 1);

    if (stats.length > MAX_MANIFEST_SECTIONS) throw new Error("INVALID_RELEASE_MANIFEST");
    return stats
      .map((stat) => ({
        section: stat.section,
        label: stat.label || sectionLabel(stat.section),
      }))
      .sort((a, b) => sectionSortKey(a.section).localeCompare(sectionSortKey(b.section)));
  },
});

/** Provider proof reads route metadata only; the active pointer already names its release. */
export const providersFor = query({
  args: {
    distro: distroValidator,
    name: v.string(),
    section: v.string(),
  },
  returns: v.object({ packages: v.array(v.string()), datasetReleaseId: v.string() }),
  handler: async (ctx, args) => {
    const active = await ctx.db.query("activeReleases")
      .withIndex("by_stage_and_locale_and_distro", q => q.eq("stage", PUBLIC_DATASET_STAGE).eq("locale", "en").eq("distro", args.distro)).unique();
    if (!active) throw new Error("ACTIVE_RELEASE_NOT_FOUND");
    const name = normalizeName(args.name);
    const section = normalizeSection(args.section);
    const page = await pageByNameAndSection(ctx, { releaseId: active.releaseId, name, section });
    if (page?.providerPackages) return { packages: page.providerPackages, datasetReleaseId: active.datasetReleaseId };
    // Legacy and alias-owned routes have no cached list; use their bounded indexed providers.
    const release = await ctx.db.get(active.releaseId);
    if (!release) throw new Error("ACTIVE_RELEASE_NOT_FOUND");
    const packages = await readProviderPackages(ctx, release, name, section, page);
    if (page?.sourcePackage && !packages.includes(page.sourcePackage)) packages.push(page.sourcePackage);
    return { packages, datasetReleaseId: active.datasetReleaseId };
  },
});

export const getManMetaByNameAndSection = query({
  args: {
    stage: publicStageCompatibilityValidator,
    distro: distroValidator,
    name: v.string(),
    section: v.string(),
  },
  returns: v.union(
    v.object({
      page: v.object({
        id: v.string(),
        locale: v.string(),
        distro: v.string(),
        name: v.string(),
        section: v.string(),
        title: v.string(),
        description: v.string(),
        sourcePackage: v.union(v.string(), v.null()),
        sourcePackageVersion: v.union(v.string(), v.null()),
        indexable: v.boolean(),
        datasetReleaseId: v.string(),
      }),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const name = normalizeName(args.name);
    const section = normalizeSection(args.section);
    const release = await requireActiveRelease(ctx, {
      stage: PUBLIC_DATASET_STAGE,
      distro: args.distro,
    });
    const page = await pageByNameAndSection(ctx, {
      releaseId: release._id,
      name,
      section,
    });
    if (!page) return null;

    return {
      page: {
        id: page.externalId,
        locale: release.locale,
        distro: release.distro,
        name: page.name,
        section: page.section,
        title: page.title,
        description: page.description,
        sourcePackage: page.sourcePackage ?? null,
        sourcePackageVersion: page.sourcePackageVersion ?? null,
        indexable: pageIsIndexable(release, page),
        datasetReleaseId: release.datasetReleaseId,
      },
    };
  },
});

// Name-only routes only redirect or list sections, so they skip document content.
export const resolveManByName = query({
  args: {
    distro: distroValidator,
    name: v.string(),
    // `?lang=` (#395): the language's sections first, then English's.
    locale: v.optional(v.string()),
  },
  returns: v.union(
    v.object({
      kind: v.literal("page"),
      name: v.string(),
      section: v.string(),
      title: v.string(),
      description: v.string(),
      datasetReleaseId: v.string(),
      translatedReleaseId: v.optional(v.union(v.string(), v.null())),
    }),
    v.object({
      kind: v.literal("ambiguous"),
      preferred: v.optional(v.string()),
      indexable: v.boolean(),
      options: v.array(v.object({ section: v.string(), title: v.string(), description: v.string() })),
      datasetReleaseId: v.string(),
      translatedReleaseId: v.optional(v.union(v.string(), v.null())),
    }),
    v.object({ kind: v.literal("alias"), name: v.string(), section: v.string(), pkg: v.optional(v.string()), datasetReleaseId: v.string(), translatedReleaseId: v.optional(v.union(v.string(), v.null())) }),
    v.object({ kind: v.literal("not_found"), datasetReleaseId: v.string(), translatedReleaseId: v.optional(v.union(v.string(), v.null())) }),
  ),
  handler: async (ctx, args) => {
    const name = normalizeName(args.name);
    const translated = args.locale && args.locale !== DEFAULT_LOCALE && isContentLocale(args.locale)
      ? await activePointer(ctx, { stage: PUBLIC_DATASET_STAGE, distro: args.distro, locale: args.locale })
      : null;
    if (translated) {
      const translatedRelease = await ctx.db.get(translated.releaseId);
      if (!translatedRelease) throw new Error("ACTIVE_RELEASE_NOT_FOUND");
      const found = await resolvePageByName(ctx, { release: translatedRelease, name });
      if (found.kind !== "not_found") {
        const datasetReleaseId = translated.datasetReleaseId;
        if (found.kind !== "page") return { ...found, ...(found.kind === "ambiguous" ? { indexable: false } : {}), datasetReleaseId };
        const { section, title, description } = found.page;
        return { kind: "page" as const, name: found.page.name, section, title, description, datasetReleaseId };
      }
    }
    const release = await requireActiveRelease(ctx, {
      stage: PUBLIC_DATASET_STAGE,
      distro: args.distro,
    });
    const result = await resolvePageByName(ctx, { release, name: normalizeName(args.name) });
    // The release this answer comes from, so a caller caching it under an expected release can check.
    const { datasetReleaseId } = release;
    const provenance = args.locale !== undefined ? { translatedReleaseId: translated?.datasetReleaseId ?? null } : {};
    if (result.kind !== "page") return { ...result, datasetReleaseId, ...provenance };
    const { section, title, description } = result.page;
    return { kind: "page" as const, name: result.page.name, section, title, description, datasetReleaseId, ...provenance };
  },
});

export const listSection = query({
  args: {
    stage: publicStageCompatibilityValidator,
    distro: distroValidator,
    section: v.string(),
    limit: v.number(),
    offset: v.optional(v.number()),
    cursor: v.optional(v.string()),
    before: v.optional(v.string()),
    // A–Z: start at the first name >= this prefix (C5 section browse).
    from: v.optional(v.string()),
  },
  returns: v.union(v.null(), v.object({
    section: v.string(),
    label: v.string(),
    limit: v.number(),
    offset: v.number(),
    total: v.number(),
    hasMore: v.boolean(),
    nextCursor: v.union(v.string(), v.null()),
    prevCursor: v.union(v.string(), v.null()),
    results: v.array(v.object({
      name: v.string(), section: v.string(), title: v.string(), description: v.string(),
    })),
  })),
  handler: async (ctx, args) => {
    const section = normalizeSection(args.section);
    const limit = boundedInt(args.limit, 1, MAX_SECTION_LIMIT);
    if (args.cursor !== undefined && args.before !== undefined) {
      throw new Error("Use either cursor or before, not both");
    }
    if (args.from !== undefined && (args.cursor !== undefined || args.before !== undefined)) {
      throw new Error("Use one of cursor, before or from");
    }
    const hasCursor = args.cursor !== undefined || args.before !== undefined || args.from !== undefined;
    const offset = boundedInt(args.offset ?? 0, 0, Number.MAX_SAFE_INTEGER);
    if (!hasCursor && offset > MAX_LEGACY_SECTION_SCAN) {
      throw new Error("Deep section pagination requires cursor or before");
    }
    const release = await requireActiveRelease(ctx, {
      stage: PUBLIC_DATASET_STAGE,
      distro: args.distro,
    });
    const stat = await ctx.db
      .query("releaseSectionStats")
      .withIndex("by_releaseId_and_section", (q) =>
        q.eq("releaseId", release._id).eq("section", section),
      )
      .unique();
    if (!stat) return null;

    // Prefer manPages over search docs: search rows carry searchText/snippetText
    // payloads that are larger than the list fields this endpoint returns.
    const pages = await ctx.db
      .query("manPages")
      .withIndex("by_releaseId_and_section_and_name", (q) => {
        const range = q.eq("releaseId", release._id).eq("section", section);
        if (args.cursor !== undefined) return range.gt("name", args.cursor);
        if (args.before !== undefined) return range.lt("name", args.before);
        if (args.from !== undefined) return range.gte("name", args.from);
        return range;
      })
      .order(args.before !== undefined ? "desc" : "asc")
      .take((hasCursor ? 0 : offset) + limit + 1);
    const visible = pages.slice(hasCursor ? 0 : offset, (hasCursor ? 0 : offset) + limit);
    if (args.before !== undefined) visible.reverse();

    let hasPrevious = offset > 0;
    let hasNext = pages.length > (hasCursor ? 0 : offset) + limit;
    // Probe only the opposite edge; name cursors read at most limit + 2 rows,
    // regardless of the display offset or position within the section.
    if (hasCursor && visible.length > 0) {
      const backward = args.before !== undefined;
      const edgeName = backward ? visible[visible.length - 1].name : visible[0].name;
      const opposite = await ctx.db
        .query("manPages")
        .withIndex("by_releaseId_and_section_and_name", (q) => {
          const range = q.eq("releaseId", release._id).eq("section", section);
          return backward ? range.gt("name", edgeName) : range.lt("name", edgeName);
        })
        .order(backward ? "asc" : "desc")
        .take(1);
      if (backward) {
        hasPrevious = hasNext;
        hasNext = opposite.length > 0;
      } else {
        hasPrevious = opposite.length > 0;
      }
    }
    const nextCursor = hasNext && visible.length > 0 ? visible[visible.length - 1].name : null;
    let prevCursor = hasPrevious && visible.length > 0 ? visible[0].name : null;
    // A seek past the section's last name (a letter after it, or a stale forward
    // cursor) finds nothing; one backward probe offers the last page instead.
    const seek = args.from ?? (args.cursor !== undefined ? `${args.cursor}\u0000` : undefined);
    if (visible.length === 0 && seek !== undefined) {
      const before = await ctx.db
        .query("manPages")
        .withIndex("by_releaseId_and_section_and_name", (q) => q.eq("releaseId", release._id).eq("section", section).lt("name", seek))
        .order("desc")
        .take(1);
      if (before.length) prevCursor = seek;
    }

    return {
      section,
      label: stat.label || sectionLabel(section),
      limit,
      offset,
      total: stat.total,
      hasMore: nextCursor !== null,
      nextCursor,
      prevCursor,
      results: visible.map((page) => ({
        name: page.name,
        section: page.section,
        title: page.title,
        description: page.description,
      })),
    };
  },
});

export const getRelated = query({
  args: {
    stage: publicStageCompatibilityValidator,
    distro: distroValidator,
    name: v.string(),
    section: v.string(),
    /** A missing page answers `{ items: [], found: false, datasetReleaseId }` instead of null. */
    reportRelease: v.optional(v.boolean()),
    /** A translated release's links (#395); English when absent. */
    locale: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const name = normalizeName(args.name);
    const section = normalizeSection(args.section);
    const locale = args.locale ?? DEFAULT_LOCALE;
    if (!isContentLocale(locale)) throw new Error("ACTIVE_RELEASE_NOT_FOUND");
    // `?lang=` (#395): the translated page's links, else English's, as the page itself resolves.
    const translated = locale === DEFAULT_LOCALE ? null : await activePointer(ctx, { stage: PUBLIC_DATASET_STAGE, distro: args.distro, locale });
    const translatedPage = translated ? await pageByNameAndSection(ctx, { releaseId: translated.releaseId, name, section }) : null;
    const release = translatedPage ? { _id: translated!.releaseId, datasetReleaseId: translated!.datasetReleaseId } : await requireActiveRelease(ctx, {
      stage: PUBLIC_DATASET_STAGE,
      distro: args.distro,
    });
    const page = translatedPage ?? await pageByNameAndSection(ctx, {
      releaseId: release._id,
      name,
      section,
    });
    // As in resolveManByName, identify the translated release that missed
    // so an English fallback can be cached under both release keys.
    const provenance = args.reportRelease && !translatedPage && locale !== DEFAULT_LOCALE
      ? { translatedReleaseId: translated?.datasetReleaseId ?? null } : {};
    // Older callers, still live during a deploy, read a missing page as null.
    if (!page) return args.reportRelease ? { items: [], found: false, datasetReleaseId: release.datasetReleaseId, ...provenance } : null;

    const [seeAlso, xrefs] = await Promise.all([
      ctx.db
        .query("manPageLinks")
        .withIndex("by_fromPageId_and_linkType", (q) =>
          q.eq("fromPageId", page._id).eq("linkType", "see_also"),
        )
        .take(MAX_RELATED),
      ctx.db
        .query("manPageLinks")
        .withIndex("by_fromPageId_and_linkType", (q) =>
          q.eq("fromPageId", page._id).eq("linkType", "xref"),
        )
        .take(MAX_RELATED),
    ]);

    // The page renders SEE ALSO itself, so RELATED is only what the body cites beyond it.
    const listed = new Set(seeAlso.map((link) => JSON.stringify([link.toName, link.toSection])));
    const items = await resolveRelatedItems(
      xrefs.filter((link) => !listed.has(JSON.stringify([link.toName, link.toSection]))),
      (targetName, targetSection) =>
        pageByNameAndSection(ctx, {
          releaseId: release._id,
          name: targetName,
          section: targetSection,
        }),
      MAX_RELATED,
    );

    // The release these links come from, so a caller caching them under an expected release can check.
    return { items, datasetReleaseId: release.datasetReleaseId, ...provenance };
  },
});

/** Distros whose active release has this page or a `.so` alias for it, in picker order. */
export const listManDistros = query({
  args: {
    name: v.string(),
    // Without a section, any section of the name counts.
    section: v.optional(v.string()),
  },
  returns: v.object({ distros: v.array(distroValidator), datasetReleaseIds: v.array(v.string()) }),
  handler: async (ctx, args) => {
    const name = normalizeName(args.name);
    const section = args.section === undefined ? null : normalizeSection(args.section);
    const active = await ctx.db
      .query("activeReleases")
      .withIndex("by_stage_and_locale_and_distro", (q) =>
        q.eq("stage", PUBLIC_DATASET_STAGE).eq("locale", "en"),
      )
      .take(DISTROS.length);

    const found = await Promise.all(
      active.map(async (item) => {
        const page = await ctx.db
          .query("manPages")
          .withIndex("by_releaseId_and_name_and_section", (q) => {
            const byName = q.eq("releaseId", item.releaseId).eq("name", name);
            return section === null ? byName : byName.eq("section", section);
          })
          .first();
        if (page) return item.distro;
        const alias = await ctx.db
          .query("manPageAliases")
          .withIndex("by_releaseId_and_name_and_section", (q) => {
            const byName = q.eq("releaseId", item.releaseId).eq("name", name);
            return section === null ? byName : byName.eq("section", section);
          })
          .first();
        return alias ? item.distro : null;
      }),
    );
    const distros = found.filter((distro): distro is Distro => distro !== null);
    distros.sort((a, b) => DISTRO_ORDER[a] - DISTRO_ORDER[b]);
    // Every active release read, so a caller can tell whether the release it expected was among them.
    return { distros, datasetReleaseIds: active.map((item) => item.datasetReleaseId) };
  },
});

type SearchHit = {
  name: string;
  section: string;
  title: string;
  description: string;
  highlights: string[];
  match?: "option" | "task";
  anchorId?: string;
  symbolKind?: 'environment' | 'files' | 'errors' | 'config' | 'subcommand' | 'shell';
  /** The generated task phrase a task match came from. */
  taskPhrase?: string;
};

// pageId is internal: the top-hit brief reads the page it ranked.
type RankedHit = SearchHit & { rank: number; pageId?: Id<"manPages">; popularityScore?: number };

function searchDocumentHit(doc: Doc<"manPageSearchDocuments">, queryText: string, rank: number): RankedHit {
  return {
    name: doc.name,
    section: doc.section,
    title: doc.title,
    description: doc.description,
    highlights: [deterministicSnippet(doc.snippetText, queryText)].filter(Boolean),
    rank,
    pageId: doc.pageId,
    popularityScore: doc.popularityScore,
  };
}

function compareHits(a: RankedHit, b: RankedHit): number {
  const rank = b.rank - a.rank;
  if (rank) return rank;
  const sectionPriority = (section: string) => section === '1' || section === '8' ? 0 : section.startsWith('3') ? 2 : 1;
  const section = sectionPriority(a.section) - sectionPriority(b.section);
  if (section) return section;
  // Popularity prior (#397): within a tie, the more installed page first.
  const popularity = (b.popularityScore ?? 0) - (a.popularityScore ?? 0);
  if (popularity) return popularity;
  const len = a.name.length - b.name.length;
  if (len) return len;
  const name = a.name.localeCompare(b.name);
  if (name) return name;
  return a.section.localeCompare(b.section);
}

/** Option rows in name order, optionally scoped to an exact name or prefix. */
async function optionFlagRowsFor(
  ctx: QueryCtx,
  args: {
    releaseId: Id<"datasetReleases">;
    section: string | null;
    flag: string;
    namePrefix: string | null;
    exactName?: boolean;
    take: number;
  },
): Promise<Array<Doc<"manPageOptionFlags">>> {
  const { releaseId, section, flag, namePrefix } = args;
  const upper = namePrefix === null ? null : prefixUpperBound(namePrefix);
  const exactName = namePrefix !== null && args.exactName;
  if (section !== null) {
    return await ctx.db
      .query("manPageOptionFlags")
      .withIndex("by_releaseId_and_section_and_flag_and_nameNorm", (q) => {
        const range = q.eq("releaseId", releaseId).eq("section", section).eq("flag", flag);
        if (exactName) return range.eq("nameNorm", namePrefix!);
        return namePrefix === null || upper === null ? range : range.gte("nameNorm", namePrefix).lt("nameNorm", upper);
      })
      .take(args.take);
  }
  return await ctx.db
    .query("manPageOptionFlags")
    .withIndex("by_releaseId_and_flag_and_nameNorm", (q) => {
      const range = q.eq("releaseId", releaseId).eq("flag", flag);
      if (exactName) return range.eq("nameNorm", namePrefix!);
      return namePrefix === null || upper === null ? range : range.gte("nameNorm", namePrefix).lt("nameNorm", upper);
    })
    .take(args.take);
}

async function optionHit(ctx: QueryCtx, row: Doc<"manPageOptionFlags">, rank: number): Promise<RankedHit | null> {
  const page = await ctx.db.get(row.pageId);
  if (!page) return null;
  return {
    name: page.name,
    section: page.section,
    title: page.title,
    description: page.description,
    highlights: [row.flags],
    match: "option",
    anchorId: row.anchorId,
    rank,
    pageId: page._id,
  };
}

/** At most eight flag ranges of three rows; group sections by page, never mix them. */
async function clusterHits(ctx: QueryCtx, releaseId: Id<"datasetReleases">, name: string, flag: string, section: string | null): Promise<RankedHit[]> {
  const groups = new Map<Id<"manPages">, { rows: Array<Doc<"manPageOptionFlags">>; done: boolean }>();
  const cached = new Map<string, Array<Doc<"manPageOptionFlags">>>();
  for (const [index, letter] of [...flag.slice(1)].entries()) {
    if (index > 0 && [...groups.values()].every((group) => group.done)) break;
    const part = `-${letter}`;
    let rows = cached.get(part);
    if (!rows) {
      rows = await optionFlagRowsFor(ctx, { releaseId, section, flag: part, namePrefix: name, exactName: true, take: 3 });
      cached.set(part, rows);
    }
    if (index === 0) for (const row of rows) groups.set(row.pageId, { rows: [], done: false });
    for (const [pageId, group] of groups) {
      if (group.done) continue;
      const row = rows.find((candidate) => candidate.pageId === pageId);
      if (!row) { groups.delete(pageId); continue; }
      group.rows.push(row);
      group.done = row.takesArgument ?? flagTakesArgument(row.flags);
    }
  }
  const hits: RankedHit[] = [];
  for (const { rows } of groups.values()) {
    const hit = await optionHit(ctx, rows[0], 0);
    if (hit) { hit.highlights = [...new Set(rows.map((row) => row.flags))]; hits.push(hit); }
  }
  return hits;
}

/** Verified-example coverage is checked before the candidate cap, not after it. */
async function bareClusterHits(ctx: QueryCtx, release: Doc<"datasetReleases">, flag: string, section: string | null): Promise<RankedHit[]> {
  const letters = [...flag.slice(1)].map(letter => `-${letter}`);
  const hints = release.flagSearchReady ? await Promise.all([...new Set(letters)].map(part => ctx.db.query("flagSearchCandidates")
    .withIndex("by_releaseId_and_generation_and_flag", q => q.eq("releaseId", release._id).eq("generation", release.flagSearchGeneration).eq("flag", part)).unique())) : [];
  const merged = new Map(hints.flatMap(row => row?.candidates ?? []).map(candidate => [candidate.pageId, candidate]));
  const preferred = [...merged.values()].filter(c => (section === null || c.section === section) && letters.every(f => c.usage.some(u => u.flag === f)))
    .sort((a, b) => compareFlagCandidates(a, b, letters));
  // Reserve release reads, every letter's candidate row, and the full 12-lookup brief.
  const take = Math.floor((40 - 2 - letters.length - (MAX_TOP_FLAG_LOOKUPS + 2)) / (letters.length + 1));
  const candidates = preferred.length ? preferred.slice(0, take) : await optionFlagRowsFor(ctx, {
    releaseId: release._id, section, flag: letters[0], namePrefix: null, take,
  });
  const hits: RankedHit[] = [];
  for (const candidate of candidates) {
    const rows: Array<Doc<"manPageOptionFlags">> = [];
    for (const part of letters) {
      if (rows.length && (rows[rows.length - 1].takesArgument ?? flagTakesArgument(rows[rows.length - 1].flags))) break;
      const row = "flag" in candidate && part === letters[0] ? candidate : await ctx.db.query("manPageOptionFlags")
        .withIndex("by_pageId_and_flag", q => q.eq("pageId", candidate.pageId).eq("flag", part)).first();
      if (!row) break;
      rows.push(row);
    }
    if (rows.length !== letters.length) continue;
    const hit = await optionHit(ctx, rows[0], 0);
    if (hit) { hit.highlights = [...new Set(rows.map(row => row.flags))]; hits.push(hit); }
  }
  return hits;
}

function rankSearchDocument(
  doc: Pick<Doc<"manPageSearchDocuments">, "nameNorm" | "descNorm">,
  queryNorm: string,
  index: number,
): number {
  // Fixed five-row windows preserve the scan's total order across offset sizes.
  // Prefixes always precede the fixed description/symbol set; only a complete
  // window is reordered for relevance and section ties.
  let rank = 10_000 - Math.floor(index / 5) * 100;
  if (doc.nameNorm === queryNorm) rank += 40;
  if (doc.nameNorm !== queryNorm && /^[_-]/.test(doc.nameNorm.slice(queryNorm.length))) rank -= 20;
  if (doc.descNorm.includes(queryNorm)) rank += 10;
  return rank;
}

/** Description hits rank below every name-prefix hit; whole-phrase matches first. */
function rankDescriptionDocument(
  doc: Pick<Doc<"manPageSearchDocuments">, "nameNorm" | "descNorm">,
  queryNorm: string,
  index: number,
): number {
  let rank = 400 - index;
  if (doc.descNorm.includes(queryNorm)) rank += 300;
  if (doc.descNorm.startsWith(queryNorm)) rank += 100;
  return rank;
}

async function searchDocsByDescription(
  ctx: QueryCtx,
  args: {
    releaseId: Id<"datasetReleases">;
    section: string | null;
    queryNorm: string;
  },
): Promise<Array<Doc<"manPageSearchDocuments">>> {
  return await ctx.db
    .query("manPageSearchDocuments")
    .withSearchIndex("search_desc", (q) => {
      const base = q.search("descNorm", args.queryNorm).eq("releaseId", args.releaseId);
      return args.section === null ? base : base.eq("section", args.section);
    })
    .take(MAX_DESCRIPTION_HITS);
}

async function textHits(
  ctx: QueryCtx,
  args: {
    releaseId: Id<"datasetReleases">;
    section: string | null;
    queryText: string;
    takeCount: number;
  },
): Promise<RankedHit[]> {
  const { releaseId, section, queryText } = args;
  const queryNorm = queryText.toLowerCase();
  // Name prefix first, then the description search index (one line per page).
  const prefixDocs = await searchDocsByNamePrefix(ctx, {
    releaseId, section, prefix: queryNorm, takeCount: Math.ceil(args.takeCount / 5) * 5,
  });

  const ranked = new Map<Id<"manPages">, RankedHit>();
  prefixDocs.forEach((doc, index) => {
    const current = ranked.get(doc.pageId);
    const rank = rankSearchDocument(doc, queryNorm, index);
    if (!current || rank > current.rank) ranked.set(doc.pageId, searchDocumentHit(doc, queryText, rank));
  });

  // Distinct prefixes fill the window and its lookahead before any description
  // can rank. Still read symbols: they can add an anchor to a visible prefix.
  const descriptionDocs = ranked.size >= args.takeCount
    ? []
    : await searchDocsByDescription(ctx, { releaseId, section, queryNorm });
  // Exact symbols only: never scan definitions or fetch document bodies at query time.
  const symbols = section === null
    ? await ctx.db.query('manPageSymbols').withIndex('by_releaseId_and_termNorm', q => q.eq('releaseId', releaseId).eq('termNorm', queryNorm.replace(/=$/, ''))).take(8)
    : await ctx.db.query('manPageSymbols').withIndex('by_releaseId_and_section_and_termNorm', q => q.eq('releaseId', releaseId).eq('section', section).eq('termNorm', queryNorm.replace(/=$/, ''))).take(8);
  const prefixWord = queryNorm.match(/[a-z0-9_]+$/)?.[0];
  const contentWords = queryNorm.split(/[^a-z0-9_]+/).filter((word) => word && !SEARCH_STOP_WORDS.has(word));

  descriptionDocs.forEach((doc, index) => {
    if (ranked.has(doc.pageId)) return;
    // Convex returns ranked any-term matches. Keep content-word overlap, not
    // stop-word-only answers such as true(1) for "how do I extract a tarball".
    const words = `${doc.nameNorm} ${doc.descNorm}`.split(/[^a-z0-9_]+/);
    const overlap = wordOverlap(words, contentWords, prefixWord);
    if (queryNorm.includes(" ") && overlap === 0) return;
    ranked.set(doc.pageId, searchDocumentHit(doc, queryText, rankDescriptionDocument(doc, queryNorm, index) + overlap * 50));
  });
  for (const symbol of symbols) {
    const existing = ranked.get(symbol.pageId);
    if (existing?.name.toLowerCase() === queryNorm) continue;
    ranked.set(symbol.pageId, { name: symbol.name, section: symbol.section, title: symbol.title, description: symbol.description,
      symbolKind: symbol.kind, highlights: [symbol.term, symbol.excerpt].filter(Boolean), anchorId: symbol.anchorId || undefined, pageId: symbol.pageId, rank: Math.max(existing?.rank ?? 0, symbol.kind === 'subcommand' && symbol.name.toLowerCase() === queryNorm.replace(' ', '-') ? 2_600 : 2_500) });
  }
  // Task phrases (B6) answer questions in words, such as "how do I extract a tarball".
  // One-letter words ("ls -l") would prefix-match most phrases.
  const taskWords = contentWords.filter((word) => word.length > 1);
  if (queryNorm.includes(" ") && taskWords.length) {
    const taskQuery = queryNorm.replace(/\b[a-z]+\b/g, (word) => taskExpansion(word, prefixWord) ? `${word} ${taskExpansion(word, prefixWord)}` : word);
    const expandedWords = [...new Set(taskWords.flatMap((word) => (taskExpansion(word, prefixWord) ? `${word} ${taskExpansion(word, prefixWord)}` : word).split(" ")))];
    for (const hit of await taskHits(ctx, { releaseId, section, queryText: taskQuery, contentWords: expandedWords, prefixWord })) {
      const existing = ranked.get(hit.pageId!);
      if (!existing || existing.rank < hit.rank) ranked.set(hit.pageId!, hit);
    }
  }
  return [...ranked.values()].sort(compareHits);
}

/**
 * A worded query reads at most eight task rows from the active release (and
 * section) through `manPageTaskPhrases`' filtered search index, and keeps at
 * most three hits. Rows are denormalized, so no page read follows.
 */
const MAX_TASK_ROWS = 8;
const MAX_TASK_HITS = 3;

async function taskHits(
  ctx: QueryCtx,
  args: { releaseId: Id<"datasetReleases">; section: string | null; queryText: string; contentWords: string[]; prefixWord?: string },
): Promise<RankedHit[]> {
  const rows = await ctx.db.query("manPageTaskPhrases")
    .withSearchIndex("search_taskText", (q) => {
      const base = q.search("taskText", args.queryText).eq("releaseId", args.releaseId);
      return args.section === null ? base : base.eq("section", args.section);
    })
    .take(MAX_TASK_ROWS);
  const hits: RankedHit[] = [];
  for (const row of rows) {
    // The phrase sharing the most content words with the query is the evidence;
    // a phrase sharing none (only stop words matched) is not a task match.
    let best: { phrase: string; overlap: number } | null = null;
    for (const phrase of row.taskText.split("\n")) {
      const words = `${row.name} ${phrase}`.toLowerCase().split(/[^a-z0-9_]+/);
      const overlap = wordOverlap(words, args.contentWords, args.prefixWord);
      if (overlap && (!best || overlap > best.overlap)) best = { phrase, overlap };
    }
    if (!best) continue;
    hits.push({
      name: row.name, section: row.section, title: row.title, description: row.description,
      highlights: [], match: "task", taskPhrase: best.phrase, pageId: row.pageId,
      popularityScore: row.popularityScore,
      rank: 2_000 + best.overlap * 100,
    });
  }
  return hits.sort((a, b) => b.rank - a.rank || (b.popularityScore ?? 0) - (a.popularityScore ?? 0) || compareHits(a, b))
    .slice(0, MAX_TASK_HITS).map((hit, index) => ({ ...hit, rank: 2_000 + MAX_TASK_HITS - index }));
}

// Names within two edits of `queryText`, for a lookup that found nothing.
// shortcut: 64 total reads across focused, transposed and first-letter
// buckets; use an ingest-time deletion index if recall beyond this cap is needed.
async function typoHits(
  ctx: QueryCtx,
  args: { releaseId: Id<"datasetReleases">; section: string | null; queryText: string },
): Promise<RankedHit[]> {
  const textNorm = args.queryText.toLowerCase();
  if (!/^[a-z0-9_.+:-]{3,64}$/.test(textNorm)) return [];
  // Doubled letters and a stray last character come first: a short name such
  // as tar sits past the first 16 names of a crowded two-letter bucket.
  const collapsed = textNorm.replace(/(.)\1+/g, "$1");
  const prefixes = [...new Set([
    ...[collapsed, textNorm.slice(0, -1)].filter((prefix) => prefix.length >= 2 && prefix !== textNorm),
    textNorm.slice(0, Math.max(2, textNorm.length - 4)), textNorm.slice(0, 2),
    textNorm[1] + textNorm[0], textNorm[0] + textNorm[2], textNorm[0],
  ])];
  const candidates = new Map<Id<"manPageSearchDocuments">, Doc<"manPageSearchDocuments">>();
  let remaining = 64;
  for (const prefix of prefixes) {
    if (remaining === 0) break;
    const docs = await searchDocsByNamePrefix(ctx, {
      releaseId: args.releaseId, section: args.section, prefix, takeCount: Math.min(16, remaining),
    });
    remaining -= docs.length;
    for (const doc of docs) candidates.set(doc._id, doc);
  }
  return [...candidates.values()]
    .filter((doc) => doc.nameNorm.length <= 64)
    .map((doc) => ({ doc, distance: nameEditDistance(textNorm, doc.nameNorm) }))
    .filter(({ distance }) => distance > 0 && distance <= 2)
    .map(({ doc, distance }) => searchDocumentHit(doc, args.queryText, 100 - distance))
    .sort(compareHits);
}

const MAX_TOP_FLAGS = 6;
/** Flag spellings looked up for the top hit; spellings of one option merge. */
const MAX_TOP_FLAG_LOOKUPS = 12;

const topHitValidator = v.union(v.null(), v.object({
  name: v.string(), section: v.string(),
  example: v.union(v.null(), v.object({
    command: v.string(), description: v.string(), source: v.union(v.literal("page"), v.literal("tldr"), v.literal("generated")),
    attribution: v.optional(v.object({ name: v.literal("tldr-pages"), url: v.string(), license: v.literal("CC-BY-4.0"), licenseUrl: v.string(), modified: v.string() })),
  })),
  flags: v.array(v.object({ flag: v.string(), anchorId: v.string(), excerpt: v.string() })),
  package: v.union(v.null(), v.string()),
}));

/**
 * The first hit's worked example and key flags (C5, fix 13). One page read, one
 * generated-layer read, and one option read per flag spelling (at most twelve). Key
 * flags are the page's verified example usage (B6 → B7), most used first;
 * without usage there are none rather than a guess.
 */
async function topHit(ctx: QueryCtx, pageId: Id<"manPages">) {
  const page = await ctx.db.get(pageId);
  if (!page) return null;
  const row = await ctx.db.query("manPageGenerated").withIndex("by_contentSha256", (q) => q.eq("contentSha256", page.contentSha256)).unique();
  const first = briefFromRecord(row)?.examples[0];
  const counts = new Map<string, number>();
  for (const usage of page.verifiedFlagUsage ?? []) counts.set(usage.flag, (counts.get(usage.flag) ?? 0) + usage.count);
  const spellings = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, MAX_TOP_FLAG_LOOKUPS);
  // Spellings of one option (-x, --extract) count together and show once, by
  // their most used spelling; a spelling the manual does not define is dropped.
  const byOption = new Map<string, { flag: string; anchorId: string; excerpt: string; count: number }>();
  for (const [flag, count] of spellings) {
    const option = await ctx.db.query("manPageOptionFlags").withIndex("by_pageId_and_flag", (q) => q.eq("pageId", page._id).eq("flag", flag)).first();
    if (!option) continue;
    const entry = byOption.get(option.anchorId);
    if (entry) entry.count += count;
    else byOption.set(option.anchorId, { flag, anchorId: option.anchorId, excerpt: option.excerpt ?? option.flags, count });
  }
  const flags = [...byOption.values()].sort((a, b) => b.count - a.count).slice(0, MAX_TOP_FLAGS)
    .map(({ flag, anchorId, excerpt }) => ({ flag, anchorId, excerpt }));
  const example = first
    ? { command: first.command, description: first.description, source: first.source, ...(first.attribution ? { attribution: first.attribution } : {}) }
    : null;
  if (!example && !flags.length) return null;
  return { name: page.name, section: page.section, example, flags, package: page.sourcePackage ?? null };
}


type SearchArgs = {
  distro: Distro; q: string; section: string | null; limit: number; offset: number; brief?: boolean; locale?: string;
};

export const search = query({
  args: {
    stage: publicStageCompatibilityValidator,
    distro: distroValidator,
    q: v.string(),
    section: v.union(v.string(), v.null()),
    limit: v.number(),
    offset: v.number(),
    // The search page and home ask for the first hit's brief; type-ahead does not.
    brief: v.optional(v.boolean()),
    // The reader's content language (#395): its translated pages first, then English.
    locale: v.optional(v.string()),
  },
  returns: v.object({
    query: v.string(),
    results: v.array(v.object({
      name: v.string(), section: v.string(), title: v.string(), description: v.string(),
      highlights: v.array(v.string()),
      match: v.optional(v.union(v.literal("option"), v.literal("task"))), anchorId: v.optional(v.string()), symbolKind: v.optional(symbolInput.fields.kind),
      taskPhrase: v.optional(v.string()),
      // Set on hits from a translated release; English hits omit it.
      locale: v.optional(v.string()),
    })),
    suggestions: v.array(v.string()),
    correctedQuery: v.optional(v.string()),
    hasMore: v.boolean(), nextOffset: v.union(v.number(), v.null()),
    top: v.optional(topHitValidator),
  }),
  handler: async (ctx, args): Promise<LocalizedSearchResponse> => {
    if (!args.q.trim()) return { query: "", results: [], suggestions: [], hasMore: false, nextOffset: null };
    const locale = args.locale ?? DEFAULT_LOCALE;
    const english = await requireActiveRelease(ctx, { stage: PUBLIC_DATASET_STAGE, distro: args.distro });
    const translated = locale !== DEFAULT_LOCALE && isContentLocale(locale)
      ? await activeRelease(ctx, { stage: PUBLIC_DATASET_STAGE, distro: args.distro, locale })
      : null;
    if (!translated) return await searchRelease(ctx, args, english);
    return await searchWithFallback(ctx, args, translated, english);
  },
});

type SearchResponse = Awaited<ReturnType<typeof searchRelease>>;
type LocalizedHit = SearchResponse["results"][number] & { locale?: string };
type LocalizedSearchResponse = Omit<Extract<SearchResponse, { top?: unknown }>, "results"> & { results: LocalizedHit[] };

/**
 * Translated hits first, then English for every route the translation lacks
 * (#395). The first page holds at most `limit - 1` translated hits, so English
 * always advances and later offsets page through English alone, skipping the
 * routes the translation answered. Reads: one translated search plus English's.
 */
async function searchWithFallback(
  ctx: QueryCtx, args: SearchArgs, translated: Doc<"datasetReleases">, english: Doc<"datasetReleases">,
): Promise<LocalizedSearchResponse> {
  const limit = boundedInt(args.limit, 1, MAX_SEARCH_LIMIT);
  const offset = boundedInt(args.offset, 0, MAX_SEARCH_OFFSET);
  const local = await searchRelease(ctx, { ...args, offset: 0, limit: Math.max(1, limit - 1), brief: false }, translated);
  // English's top hit leads only when the language has no hit on this page.
  const englishLeads = offset > 0 || local.results.length === 0;
  const fallback = await searchRelease(ctx, { ...args, offset, limit, brief: Boolean(args.brief) && englishLeads }, english);
  const key = (hit: { name: string; section: string }) => `${hit.name}\u0000${hit.section}`;
  const answered = new Set(local.results.map(key));
  const results: LocalizedHit[] = offset === 0
    ? local.results.slice(0, Math.max(1, limit - 1)).map((hit) => ({ ...hit, locale: translated.locale }))
    : [];
  let consumed = 0;
  for (const hit of fallback.results) {
    if (results.length >= limit) break;
    consumed++;
    if (!answered.has(key(hit))) results.push(hit);
  }
  const moreEnglish = consumed < fallback.results.length || fallback.hasMore;
  const nextOffset = moreEnglish && offset + consumed < MAX_SEARCH_OFFSET
    ? Math.min(offset + Math.max(consumed, 1), MAX_SEARCH_OFFSET) : null;
  const suggestions = results.length ? [] : fallback.suggestions;
  const englishFirst = results[0] && results[0].locale === undefined;
  return {
    query: fallback.query,
    results,
    suggestions,
    ...(suggestions.length && fallback.correctedQuery ? { correctedQuery: fallback.correctedQuery } : {}),
    hasMore: nextOffset !== null,
    nextOffset,
    ...(args.brief ? { top: englishFirst ? fallback.top ?? null : null } : {}),
  };
}

async function searchRelease(ctx: QueryCtx, args: SearchArgs, release: Doc<"datasetReleases">) {
    const queryText = args.q.trim().replace(/\s+/g, " ").slice(0, 120).trim();
    if (!queryText) {
      return { query: queryText, results: [], suggestions: [], hasMore: false, nextOffset: null };
    }
    const citation = /^([^\s()]+)\(([0-9][a-z0-9]*)\)$/i.exec(queryText);
    const section = citation ? normalizeSection(citation[2]) : args.section ? normalizeSection(args.section) : null;
    const limit = boundedInt(args.limit, 1, MAX_SEARCH_LIMIT);
    const offset = boundedInt(args.offset, 0, MAX_SEARCH_OFFSET);
    const takeCount = Math.min(offset + limit + 5, MAX_SEARCH_OFFSET + MAX_SEARCH_LIMIT);

    // Single flags retain the existing 43-read first page / 303-read maximum.
    // Missing clusters use at most 24 option rows and three pages across sections.
    const optionQuery = parseOptionQuery(queryText);
    const isOptionQuery = optionQuery.flags.length === 1 && optionQuery.words.length <= 1;
    let textQuery = citation ? citation[1] : queryText;
    let visible: RankedHit[] | null = null;
    let hasMore = false;
    if (isOptionQuery) {
      const [flag] = optionQuery.flags;
      const name = optionQuery.words.length ? normalizeName(optionQuery.words[0]) : null;
      const isNamedCluster = name !== null && /^-[a-zA-Z0-9]{2,8}$/.test(flag);
      const lookup = {
        releaseId: release._id, section, namePrefix: name,
        exactName: isNamedCluster, take: offset + limit + 1,
      };
      let rows = await optionFlagRowsFor(ctx, { ...lookup, flag });
      if (!rows.length && flag.startsWith("--") && flag !== flag.toLowerCase()) {
        rows = await optionFlagRowsFor(ctx, { ...lookup, flag: flag.toLowerCase() });
      }
      if (!rows.length && name === null && /^-[a-zA-Z0-9]{2,8}$/.test(flag)) {
        const hits = await bareClusterHits(ctx, release, flag, section);
        visible = hits.slice(offset, offset + limit);
        hasMore = hits.length > offset + limit;
      }
      if (!rows.length && isNamedCluster) {
        const hits = await clusterHits(ctx, release._id, name!, flag, section);
        if (hits.length) {
          visible = hits.slice(offset, offset + limit);
          hasMore = hits.length > offset + limit;
        } else {
          const exactCommand = await ctx.db.query("manPages")
            .withIndex("by_releaseId_and_name_and_section", (q) => q.eq("releaseId", release._id).eq("name", name!))
            .first();
          // A command prefix such as `fin -name` still finds find's real flag.
          if (!exactCommand) rows = await optionFlagRowsFor(ctx, { ...lookup, exactName: false, flag });
        }
      }
      const hints = visible === null && name === null && release.flagSearchReady ? await ctx.db.query("flagSearchCandidates")
        .withIndex("by_releaseId_and_generation_and_flag", q => q.eq("releaseId", release._id).eq("generation", release.flagSearchGeneration).eq("flag", flag.startsWith("--") ? flag.toLowerCase() : flag)).unique() : null;
      const preferred = (hints?.candidates ?? []).filter(c => section === null || c.section === section);
      if (rows.length || preferred.length) {
        const candidates: Array<RankedHit | Doc<"manPageOptionFlags">> = [
          ...preferred.map(c => ({ ...c, highlights: [c.flags], match: "option" as const, rank: 0 })),
          ...rows.filter(row => !preferred.some(c => c.pageId === row.pageId)),
        ];
        visible = [];
        for (const row of candidates.slice(offset, offset + limit)) {
          const hit = "rank" in row ? row : await optionHit(ctx, row, 0);
          if (hit) visible.push(hit);
        }
        hasMore = candidates.length > offset + limit;
      } else if (visible === null) {
        if (!name) return { query: queryText, results: [], suggestions: [], hasMore: false, nextOffset: null };
        textQuery = name;
      }
    }
    let ordered: RankedHit[] = [];
    let suggestions: string[] = [];
    if (visible === null) {
      ordered = await textHits(ctx, {
        releaseId: release._id,
        section,
        queryText: textQuery,
        takeCount,
      });
      // man(7) is a .so alias to groff_man(7) in Linux releases. Keep the
      // citation's URL, which the reader already redirects to its target.
      if (citation && !ordered.some((hit) => normalizeName(hit.name) === normalizeName(textQuery))) {
        const alias = await ctx.db.query("manPageAliases")
          .withIndex("by_releaseId_and_name_and_section", (q) => q
            .eq("releaseId", release._id).eq("name", normalizeName(textQuery)).eq("section", section!))
          .unique();
        if (alias) {
          const target = await pageByNameAndSection(ctx, {
            releaseId: release._id, name: alias.targetName, section: alias.targetSection,
          });
          if (target && (!alias.targetPackage || alias.targetPackage === target.sourcePackage)) ordered.unshift({
            name: alias.name, section: alias.section, title: `${alias.name}(${alias.section})`,
            description: target.description, highlights: [], rank: 20_000,
          });
        }
      }
      if (citation && !ordered.some((hit) => normalizeName(hit.name) === normalizeName(textQuery))) {
        const name = normalizeName(textQuery);
        const pages = await ctx.db.query("manPages")
          .withIndex("by_releaseId_and_name_and_section", (q) => q.eq("releaseId", release._id).eq("name", name)
            .gte("section", section!).lt("section", prefixUpperBound(section!)))
          .take(8);
        if (pages.length) ordered = pages.map((page) => ({
          name: page.name, section: page.section, title: page.title,
          description: page.description, highlights: [], rank: 20_000, pageId: page._id,
        }));
      }
      if (!ordered.length && !optionQuery.flags.length) {
        ordered = await typoHits(ctx, { releaseId: release._id, section, queryText: textQuery });
        suggestions = [...new Set(ordered.map((hit) => hit.name))].slice(0, 5);
      }
      visible = ordered.slice(offset, offset + limit);
      hasMore = ordered.length > offset + visible.length;
    }
    // Never advertise an offset the handler will clamp backward (MAX_SEARCH_OFFSET).
    const nextOffset =
      hasMore && offset < MAX_SEARCH_OFFSET ? Math.min(offset + visible.length, MAX_SEARCH_OFFSET) : null;
    const top = args.brief && offset === 0 && visible[0]?.pageId ? await topHit(ctx, visible[0].pageId) : null;

    return {
      query: queryText,
      results: visible.map((hit) => ({
        name: hit.name,
        section: hit.section,
        title: hit.title,
        description: hit.description,
        highlights: hit.highlights,
        ...(hit.symbolKind ? {symbolKind: hit.symbolKind} : {}),
        ...(hit.anchorId ? { anchorId: hit.anchorId, ...(hit.match === 'option' ? { match: 'option' as const } : {}) } : {}),
        ...(hit.match === 'task' && hit.taskPhrase ? { match: 'task' as const, taskPhrase: hit.taskPhrase } : {}),
      })),
      suggestions,
      ...(suggestions.length ? { correctedQuery: suggestions[0] } : {}),
      hasMore: nextOffset !== null,
      nextOffset,
      ...(args.brief ? { top } : {}),
    };
}

export const suggest = query({
  args: {
    stage: publicStageCompatibilityValidator,
    distro: distroValidator,
    name: v.string(),
    // The man page 404 asks for spelling corrections when no name has this prefix.
    // Type-ahead callers leave it off, so a keystroke never pays for them.
    typos: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const name = normalizeName(args.name);
    const release = await requireActiveRelease(ctx, {
      stage: PUBLIC_DATASET_STAGE,
      distro: args.distro,
    });
    const docs = await searchDocsByNamePrefix(ctx, {
      releaseId: release._id,
      section: null,
      prefix: name,
      takeCount: 10,
    });
    const hits = docs.length || !args.typos
      ? docs
      : (await typoHits(ctx, { releaseId: release._id, section: null, queryText: name })).slice(0, 10);

    return {
      query: name,
      datasetReleaseId: release.datasetReleaseId,
      suggestions: hits.map((hit) => ({
        name: hit.name,
        section: hit.section,
        description: hit.description,
      })),
    };
  },
});

export const listLicenses = query({
  args: {
    stage: publicStageCompatibilityValidator,
    distro: distroValidator,
    cursor: v.optional(v.string()),
    datasetReleaseId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const release = await requireActiveRelease(ctx, {
      stage: PUBLIC_DATASET_STAGE,
      distro: args.distro,
    });
    if (args.datasetReleaseId && args.datasetReleaseId !== release.datasetReleaseId) throw new Error("RELEASE_CHANGED");
    const manifest = await ctx.db.query("releaseManifests")
      .withIndex("by_releaseId", (q) => q.eq("releaseId", release._id)).unique();
    const manifestMetadata = manifest?.storageId ? await ctx.db.system.get(manifest.storageId) : null;
    const packages = await ctx.db
      .query("licensePackages")
      .withIndex("by_releaseId_and_packageName", (q) => {
        const range = q.eq("releaseId", release._id);
        return args.cursor === undefined ? range : range.gt("packageName", args.cursor);
      })
      .take(5001);
    const visible = packages.slice(0, 5000);

    return {
      datasetReleaseId: release.datasetReleaseId,
      ingestedAt: release.ingestedAt,
      imageRef: release.imageRef,
      imageDigest: release.imageDigest,
      packageManifest: parseJsonObject(manifest?.json),
      packageManifestUrl: manifest?.storageId ? await ctx.storage.getUrl(manifest.storageId) : null,
      packageManifestBytes: manifestMetadata?.size ?? null,
      nextCursor: packages.length > 5000 ? visible[visible.length - 1].packageName : null,
      packages: visible.map((pkg) => ({
        name: pkg.packageName,
        version: pkg.version,
        hasLicenseText: pkg.hasLicenseText,
      })),
    };
  },
});

export const getLicense = query({
  args: {
    stage: publicStageCompatibilityValidator,
    distro: distroValidator,
    packageName: v.string(),
  },
  handler: async (ctx, args) => {
    const pkg = args.packageName.trim().toLowerCase();
    const release = await requireActiveRelease(ctx, {
      stage: PUBLIC_DATASET_STAGE,
      distro: args.distro,
    });
    const license = await ctx.db
      .query("licenses")
      .withIndex("by_releaseId_and_packageName", (q) =>
        q.eq("releaseId", release._id).eq("packageName", pkg),
      )
      .unique();
    if (!license) return null;
    const textUrl = license.storageId ? await ctx.storage.getUrl(license.storageId) : null;
    if (license.storageId && !textUrl) throw new Error("LICENSE_FILE_MISSING");
    return {
      package: pkg,
      licenseId: license.licenseId,
      licenseName: license.licenseName,
      text: license.licenseText,
      ...(textUrl ? { textUrl } : {}),
    };
  },
});

export const listSeoReleases = query({
  args: {
    stage: publicStageCompatibilityValidator,
  },
  returns: v.object({
    urlsPerFile: v.number(),
    items: v.array(v.object({ distro: distroValidator, datasetReleaseId: v.string(), ingestedAt: v.string(), pageCount: v.number() })),
  }),
  handler: async (ctx) => {
    const releases = await Promise.all(
      DISTROS.map(async (distro) => {
        const release = await activeRelease(ctx, { stage: PUBLIC_DATASET_STAGE, distro });
        if (!release) return null;
        return {
          distro,
          datasetReleaseId: release.datasetReleaseId,
          ingestedAt: release.ingestedAt,
          pageCount: sitemapPageCount(release),
        };
      }),
    );

    return {
      urlsPerFile: SITEMAP_URLS_PER_FILE,
      items: releases.filter((item): item is NonNullable<typeof item> => item !== null),
    };
  },
});

export const listSitemapPageChunk = query({
  args: {
    stage: publicStageCompatibilityValidator,
    distro: distroValidator,
    page: v.number(),
    paginationOpts: paginationOptsValidator,
  },
  returns: v.union(v.null(), v.object({
    datasetReleaseId: v.string(), items: v.array(v.object({ name: v.string(), section: v.string() })),
    page: v.number(), isDone: v.boolean(), continueCursor: v.string(),
  })),
  handler: async (ctx, args) => {
    const release = await activeRelease(ctx, {
      stage: PUBLIC_DATASET_STAGE,
      distro: args.distro,
    });
    if (!release) return null;
    if (!Number.isSafeInteger(args.page) || args.page < 1 ||
        args.page > Math.ceil(sitemapPageCount(release) / SITEMAP_URLS_PER_FILE)) return null;
    const paginationOpts = {
      ...args.paginationOpts,
      numItems: boundedInt(args.paginationOpts.numItems, 1, SITEMAP_CHUNK_ITEMS),
    };
    const result = await ctx.db
      .query("manPages")
      .withIndex("by_releaseId_and_sitemapPage_and_name", (q) =>
        q.eq("releaseId", release._id).eq("sitemapPage", args.page),
      )
      .paginate(paginationOpts);
    if (!result.page.length && args.paginationOpts.cursor === null) return null;
    return {
      datasetReleaseId: release.datasetReleaseId,
      items: result.page.filter((page) => pageIsIndexable(release, page)).map((page) => ({ name: page.name, section: page.section })),
      page: args.page,
      isDone: result.isDone,
      continueCursor: result.continueCursor,
    };
  },
});
