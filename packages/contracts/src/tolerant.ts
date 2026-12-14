import type { z } from "zod";

// 応答を読む側の緩め方。厳しい形（strictObject）のまま照らし、知らない項目だけを落として読む。
// 形の正本は 1 つのままなので、要求の検査と、API と生成物の検査は、余分な項目を今までどおり拒む（docs/nd-factory/detail/contracts.md の「応答を読む側」）

export function readTolerant<S extends z.ZodType>(schema: S, body: unknown): z.ZodSafeParseResult<z.output<S>> {
  const strict = schema.safeParse(body);
  if (strict.success) return strict;
  const unknown = strict.error.issues.filter((issue) => issue.code === "unrecognized_keys");
  // 知っている項目の誤りが 1 つでもあれば、落としても読めない
  if (unknown.length < strict.error.issues.length) return strict;
  const copy: unknown = structuredClone(body);
  for (const { path, keys } of unknown) {
    const target = path.reduce<unknown>((value, key) => (value as Record<PropertyKey, unknown>)[key], copy) as Record<string, unknown>;
    for (const key of keys) delete target[key];
  }
  return schema.safeParse(copy);
}
