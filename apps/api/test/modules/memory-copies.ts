import type { CatalogCopies } from "../../src/modules/plugins/catalog.ts";

/** 検索の元の写しの置き場の偽物。版の条件は、本物と同じに見る */
export function memoryCopies(): CatalogCopies & { readonly texts: Map<string, { text: string; tag: string }> } {
  const texts = new Map<string, { text: string; tag: string }>();
  let version = 0;
  return {
    texts,
    read: async (source) => texts.get(source) ?? null,
    readLines: async (source) => {
      const stored = texts.get(source);
      return stored === undefined ? null : { lines: (async function* () { yield* stored.text.split("\n"); })(), tag: stored.tag };
    },
    replace: async (source, text, tag) => {
      if ((texts.get(source)?.tag ?? null) !== tag) return null;
      texts.set(source, { text, tag: `v${(version += 1)}` });
      return `v${version}`;
    },
  };
}
