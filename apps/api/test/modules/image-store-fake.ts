import type { ImageStore } from "../../src/modules/local/input-images.ts";

// 画像の一時置き場の代わり。ライフサイクルが置いた日時から数えて消すことも真似る

export type Stored = { type: string; bytes: number; sha256: string };

const DAY_MS = 86_400_000;
// infra/lib/app-stack.ts の addInputImages の規則と同じ頭と日数（infra/test/app-stack/machines.test.ts が確かめる）
const RULES = [
  { prefix: "mch_", days: 1 },
  { prefix: "held/", days: 30 },
];

export function fakeImageStore(nowMs: () => number = () => 0) {
  const objects = new Map<string, Stored>();
  const placedAt = new Map<string, number>();
  const asked: { key: string; facts: Stored }[] = [];
  const put = (key: string, facts: Stored) => {
    objects.set(key, facts);
    placedAt.set(key, nowMs());
  };
  /** ライフサイクルの規則で消える画像を消す */
  const expire = () => {
    for (const { prefix, days } of RULES) for (const key of [...objects.keys()]) if (key.startsWith(prefix) && nowMs() - (placedAt.get(key) ?? 0) > days * DAY_MS) objects.delete(key);
  };
  const store: ImageStore = {
    uploadTarget: async (key, facts) => {
      asked.push({ key, facts });
      return { url: "https://example.com/images", fields: { key } };
    },
    downloadUrl: async (key) => `https://example.com/images/${key}?signed`,
    find: async (key) => objects.get(key) ?? null,
    copy: async (from, to, { type, sha256 }) => {
      const source = objects.get(from);
      if (source === undefined) throw new Error("写す元が無い");
      put(to, { ...source, type, sha256 });
    },
    remove: async (key) => void objects.delete(key),
  };
  return { objects, asked, store, put, expire };
}
