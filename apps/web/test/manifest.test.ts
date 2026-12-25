// @vitest-environment node
import { ND_FACTORY_APP_HEADER, ND_FACTORY_APP_VALUE } from "@nd-factory/contracts/app-mark";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// アプリとして開く（#1323）。Chrome がアドレスバーに「インストール」を出す条件と、リンクをアプリの窓で開く設定を、
// 配信する manifest とアイコンのファイルで確かめる。条件の出典は docs/nd-factory/detail/web-app-window.md

type Icon = { src: string; sizes: string; type: string; purpose?: string };
type Manifest = Record<string, unknown> & { icons: Icon[] };

const PUBLIC = new URL("../public/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("manifest.webmanifest", PUBLIC), "utf8")) as Manifest;
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");

// PNG の幅と高さは、署名の 8 バイトの後の IHDR の塊（長さ 4・種類 4 の後）に、ビッグエンディアンで並ぶ
function pngSize(path: string): string {
  const bytes = readFileSync(new URL(`.${path}`, PUBLIC));
  expect(bytes.subarray(1, 4).toString("latin1")).toBe("PNG");
  return `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`;
}

const pngs = (purpose: string) => manifest.icons.filter((icon) => icon.type === "image/png" && (icon.purpose ?? "any").split(" ").includes(purpose));

describe("インストールできる条件", () => {
  it("名前・開始の URL・窓の表示があり、開始の URL が範囲の中にある", () => {
    expect(manifest.name).toBe("nd-factory");
    expect(manifest.short_name).toBe("nd-factory");
    expect(manifest.display).toBe("standalone");
    expect(String(manifest.start_url).startsWith(String(manifest.scope))).toBe(true);
    expect(manifest.prefer_related_applications).not.toBe(true);
  });

  it("id は前の既定（開始の URL）と同じで、インストール済みのアプリを別のアプリにしない", () => {
    expect(manifest.id).toBe(manifest.start_url);
  });

  it("192 px と 512 px の PNG のアイコンと、512 px の maskable のアイコンがあり、ファイルの大きさが sizes と合う", () => {
    expect(pngs("any").map((icon) => icon.sizes)).toEqual(expect.arrayContaining(["192x192", "512x512"]));
    expect(pngs("maskable").map((icon) => icon.sizes)).toContain("512x512");
    for (const icon of manifest.icons.filter((i) => i.type === "image/png")) expect(pngSize(icon.src)).toBe(icon.sizes);
  });

  it("フロントが manifest を読み、iOS のホーム画面のアイコンも PNG を指す", () => {
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
    const touch = /<link rel="apple-touch-icon" href="([^"]+)"/.exec(html)?.[1];
    expect(touch).toBeDefined();
    expect(pngSize(touch!)).toBe("192x192");
  });
});

describe("リンクをアプリの窓で開く", () => {
  it("範囲の中のリンクは、インストール済みのアプリが受け、開いているアプリの窓をその URL へ移す", () => {
    expect(manifest.handle_links).toBe("preferred");
    expect(manifest.launch_handler).toEqual({ client_mode: ["navigate-existing", "auto"] });
  });
});

it("開いたままのページを Chrome の拡張機能が nd-factory と見分ける印が、HTML にある", () => {
  expect(html).toContain(`<meta name="${ND_FACTORY_APP_HEADER}" content="${ND_FACTORY_APP_VALUE}" />`);
});
