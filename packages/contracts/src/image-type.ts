// フロントの中で開ける画像の種類（docs/nd-factory/detail/documents.md の「画像」）。API とフロントが同じものを使う。SVG は外の資源を読める形を持つので開かない

export const IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];
const TYPES: ReadonlyMap<string, ImageMediaType> = new Map([["png", "image/png"], ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"], ["gif", "image/gif"], ["webp", "image/webp"]]);

/** ファイルの名前から決める画像の種類。開けない形式なら null */
export const imageTypeOf = (path: string): ImageMediaType | null => TYPES.get(/\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? "") ?? null;
