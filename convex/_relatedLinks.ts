import type { Doc } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { pageByNameAndSection } from "./_releaseLookups";

const MAX_RELATED = 50;

export type RelatedItem = Pick<Doc<"manPages">, "name" | "section" | "title" | "description">;
type RelatedLink = Pick<Doc<"manPageLinks">, "toName" | "toSection" | "toTitle" | "toDescription" | "toMissing">;
type ResolveTarget = (name: string, section: string) => Promise<RelatedItem | null>;

export function cachedRelatedItem(link: RelatedLink): RelatedItem | null {
  if (link.toTitle === undefined || link.toDescription === undefined) return null;
  return {
    name: link.toName,
    section: link.toSection,
    title: link.toTitle,
    description: link.toDescription,
  };
}

export async function resolveRelatedItems(
  links: RelatedLink[],
  resolveTarget: ResolveTarget,
  limit: number,
): Promise<RelatedItem[]> {
  const seen = new Set<string>();
  const uniqueLinks = links.filter((link) => {
    const key = JSON.stringify([link.toName, link.toSection]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const items = await Promise.all(uniqueLinks.map(async (link) => {
    if (link.toMissing) return null;
    const item = cachedRelatedItem(link) ?? await resolveTarget(link.toName, link.toSection);
    if (!item) return null;
    return {
      name: item.name,
      section: item.section,
      title: item.title,
      description: item.description,
    };
  }));
  return items.filter((item): item is RelatedItem => item !== null).slice(0, limit);
}

export async function relatedForPage(ctx: QueryCtx, page: Doc<"manPages">) {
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
  return await resolveRelatedItems(
    xrefs.filter((link) => !listed.has(JSON.stringify([link.toName, link.toSection]))),
    (targetName, targetSection) =>
      pageByNameAndSection(ctx, {
        releaseId: page.releaseId,
        name: targetName,
        section: targetSection,
      }),
    MAX_RELATED,
  );
}
