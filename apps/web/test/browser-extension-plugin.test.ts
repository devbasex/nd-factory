// @vitest-environment node
import { SECRET_SHAPES } from "@nd-factory/contracts/data";
import { strFromU8, unzipSync } from "fflate";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { packExtension } from "../scripts/browser-extension-plugin.ts";

// フロントから配る拡張機能の zip（docs/nd-factory/detail/browser-extension.md の「バージョンと配布物」）。読み込んで動くことは e2e/local-browsers.spec.ts が見る

// 認証情報の付いた URL の形は、1 行に縮めたコードのどこかの `:` と `@` にも当たる。URL は下のホストの一覧で見る
const SECRETS = SECRET_SHAPES.valuePatterns.filter(({ name }) => name !== "url_with_credentials");

let packed: Awaited<ReturnType<typeof packExtension>>;
let files: Record<string, string>;
beforeAll(async () => {
  packed = await packExtension();
  files = Object.fromEntries(Object.entries(unzipSync(packed.zip)).map(([name, content]) => [name, strFromU8(content, name.endsWith(".png"))]));
}, 60_000);

describe("配布する zip", () => {
  it("展開したフォルダーをそのまま読み込めるよう、根にマニフェストと、それが指すファイルを持つ", () => {
    const manifest = JSON.parse(files["manifest.json"]!) as { version: string; background: { service_worker: string }; action: { default_popup: string } };
    expect(Object.keys(files)).toEqual(expect.arrayContaining([manifest.background.service_worker, manifest.action.default_popup, "page.js", "scope.html", "_locales/ja/messages.json", "_locales/en/messages.json"]));
    expect(manifest.version).toBe(packed.version);
  });

  it("Chrome が読めるバージョン（65535 までの 4 つの数）を持つ", () => {
    expect(packed.version).toMatch(/^\d{4}\.\d{3,4}\.\d{1,4}\.\d{1,5}$/);
    for (const part of packed.version.split(".")) expect(Number(part)).toBeLessThanOrEqual(65_535);
  });

  it("バージョンのもとのコミットを、束ねた元の履歴から引ける", () => {
    const { commits, paths } = packed.history();
    expect(commits.map(({ version }) => version)).toContain(packed.version.split(".").slice(0, 3).join("."));
    expect(paths).toEqual(expect.arrayContaining(["apps/browser-extension/public", "apps/browser-extension/src/background.ts"]));
  });

  it("ソースマップと、環境の URL と、秘密の形の値を入れない", () => {
    expect(Object.keys(files).filter((name) => !/\.(js|json|html|png)$/.test(name))).toEqual([]);
    for (const [name, text] of Object.entries(files)) {
      expect(text, name).not.toContain("sourceMappingURL");
      expect(SECRETS.filter(({ pattern }) => new RegExp(pattern, "u").test(text)), name).toEqual([]);
      const hosts = [...text.matchAll(/(?:https?|wss?):\/\/([\w.-]+)/g)].map(([, host]) => host);
      // json-schema.org は zod が形の名前に使う。localhost は、足せるオリジンの判定にある
      expect(hosts.filter((host) => !["json-schema.org", "localhost"].includes(host!)), name).toEqual([]);
    }
    const manifest = JSON.parse(files["manifest.json"]!) as object;
    // content_security_policy を書くと、外からコードを読み込む形に緩められる
    for (const key of ["content_scripts", "externally_connectable", "content_security_policy"]) expect(manifest).not.toHaveProperty(key);
    // どの設置にも共通の、API のホストだけ
    expect(manifest).toMatchObject({ host_permissions: ["https://*.amazonaws.com/*"] });
  });
});

it("ストアに出すファイルを作るコマンドが、フロントが配るものと同じ zip を 1 つ作る", async () => {
  const out = mkdtempSync(join(tmpdir(), "nd-extension-store-"));
  const argv = process.argv;
  try {
    // 束ね直さず、上で束ねたものを渡す
    vi.doMock("../scripts/browser-extension-plugin.ts", () => ({ packExtension: async () => packed }));
    process.argv = [argv[0]!, "pack-browser-extension.ts", out];
    await import("../scripts/pack-browser-extension.ts");
    expect(readdirSync(out)).toEqual([`nd-factory-chrome-${packed.version}.zip`]);
    expect(readFileSync(join(out, `nd-factory-chrome-${packed.version}.zip`)).equals(packed.zip)).toBe(true);
  } finally {
    process.argv = argv;
    rmSync(out, { recursive: true, force: true });
  }
});
