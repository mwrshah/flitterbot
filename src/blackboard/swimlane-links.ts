type LegacySwimlaneLinks = {
  webOrigins: ReadonlySet<string>;
  legacyIds: ReadonlyMap<string, string>;
  swimlaneIds: ReadonlySet<string>;
};

export type SwimlaneLinkRewrite =
  | { kind: "unchanged" }
  | { kind: "rewritten"; href: string }
  | { kind: "unresolved"; legacyId: string };

export function rewriteSwimlaneLink(
  href: string,
  { webOrigins, legacyIds, swimlaneIds }: LegacySwimlaneLinks,
): SwimlaneLinkRewrite {
  const absolute = /^https?:\/\//i.test(href);
  if (!absolute && !/^\/streams(?:[/?#]|$)/.test(href)) return { kind: "unchanged" };
  const parts = /^(https?:\/\/[^/?#]+)?(\/streams(?:\/[^/?#]*)?)([?#][\s\S]*)?$/i.exec(href);
  const [, authority = "", pathname, suffix = ""] = parts ?? [];
  if (!pathname?.startsWith("/streams")) return { kind: "unchanged" };
  if (absolute) {
    const url = URL.parse(href);
    if (
      !url ||
      url.username ||
      url.password ||
      url.pathname !== pathname ||
      !webOrigins.has(url.origin)
    ) {
      return { kind: "unchanged" };
    }
  }
  const segment = pathname.slice("/streams/".length);
  if (!segment || segment === "default")
    return { kind: "rewritten", href: `${authority}/${suffix}` };
  let id: string;
  try {
    id = decodeURIComponent(segment);
  } catch {
    return { kind: "unresolved", legacyId: segment };
  }
  const target = swimlaneIds.has(id) ? id : legacyIds.get(id);
  if (!target || !swimlaneIds.has(target)) return { kind: "unresolved", legacyId: id };
  return { kind: "rewritten", href: `${authority}/${encodeURIComponent(target)}${suffix}` };
}
