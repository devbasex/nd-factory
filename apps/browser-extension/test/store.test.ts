// @vitest-environment node
import { decode } from "fast-png";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import manifest from "../public/manifest.json" with { type: "json" };
import en from "../public/_locales/en/messages.json" with { type: "json" };
import ja from "../public/_locales/ja/messages.json" with { type: "json" };

// Chrome ウェブストアに出す文と図（docs/operations/browser-extension-store.md）
const STORE = join(import.meta.dirname, "../../../docs/operations/browser-extension-store");
const listing = readFileSync(join(STORE, "listing.md"), "utf8");

describe("ストアに出す文と図", () => {
  it("マニフェストの権限のそれぞれに、英語の理由と日本語の訳がある。要らなくなった理由は残さない", () => {
    const section = /^### 権限の理由\n(.*?)^### /ms.exec(listing)![1]!;
    const reasons = section.split(/^#### /m).slice(1);
    expect(reasons.map((reason) => reason.split("\n", 1)[0]).sort()).toEqual([...manifest.permissions.map((name) => `\`${name}\``), "ホストの権限"].sort());
    for (const reason of reasons) {
      const [, english, japanese] = /```text\n(.+?)\n```\n\n(.+)/s.exec(reason) ?? [];
      expect(english, reason).toMatch(/^[\x20-\x7e]{40,}$/);
      expect(japanese, reason).toMatch(/[ぁ-ん]/);
    }
    for (const pattern of [...manifest.host_permissions, ...manifest.optional_host_permissions]) expect(section).toContain(`\`${pattern}\``);
  });

  // https://developer.chrome.com/docs/extensions/reference/manifest/description
  it.each(Object.entries({ ja, en }))("%s の短い説明が、ストアの上限の 132 字に収まる", (_locale, messages) => {
    expect(messages.description.message.length).toBeLessThanOrEqual(132);
  });

  // https://developer.chrome.com/docs/webstore/images
  it("欄に入れる文が指す図が、ストアの決まりの大きさである", () => {
    const files = [...new Set([...listing.matchAll(/\]\(([\w-]+\.png)\)/g)].map(([, file]) => file!))];
    const sizes = Object.fromEntries(
      files.map((file) => {
        const png = readFileSync(join(STORE, file));
        return [file, [png.readUInt32BE(16), png.readUInt32BE(20)]];
      }),
    );
    const shots = ["ja", "en"].flatMap((locale) => ["1-add", "2-allow", "3-disconnect"].map((name) => [`${locale}-${name}.png`, [1280, 800]] as const));
    expect(sizes).toEqual({ ...Object.fromEntries(shots), "promo.png": [440, 280] });
  });

  // 同じ決まりのアイコンの節。128x128 のうち、絵は中央の 96x96 で、各辺 16 ピクセルは透明な余白
  it("128x128 のアイコンは、各辺 16 ピクセルが完全に透明で、中央の 96x96 に暗い地と明るい工場の形がある", () => {
    const { width, height, channels, data } = decode(readFileSync(join(import.meta.dirname, "../public", manifest.icons["128"])));
    expect([width, height, channels]).toEqual([128, 128, 4]);
    const pixels = Array.from({ length: width * height }, (_, i) => ({ x: i % width, y: Math.floor(i / width), rgba: [...data.subarray(i * 4, i * 4 + 4)] }));
    const inArt = ({ x, y }: { x: number; y: number }) => Math.min(x, y) >= 16 && Math.max(x, y) < 112;
    expect(pixels.filter((pixel) => !inArt(pixel) && pixel.rgba[3] !== 0)).toEqual([]);
    const art = pixels.filter(inArt).map(({ rgba }) => rgba.join());
    // 絵の地は 96x96 の隅まであり、白い背景でも黒い背景でも、地と形のどちらかが背景と見分けられる
    expect([art[0], art.at(-1)]).toEqual(["31,41,55,255", "31,41,55,255"]);
    expect(art).toContain("249,250,251,255");
  });
});
