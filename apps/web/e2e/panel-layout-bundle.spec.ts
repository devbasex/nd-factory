import { expect, type Page, test } from "@playwright/test";
import { throttle } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { humanLine, newWorld, pushLines, serveLocal, urlOf } from "./support/local-server.ts";

// パネルの配置（Dockview）で増えた束ねた JS が、性能の目標（docs/nd-factory/detail/web-foundation.md の「性能の目標」。スマートフォンの LCP）に
// 響かないこと（docs/nd-factory/panel-layout-build.md の「束ねた JS の量」）。Dockview は配置を使う 1024 px 以上でだけ遅れて読み込むので、
// それより狭い幅では、4G 相当の回線で会話を開くまでに読んだ JS に Dockview のコードが無い（増える量が 0）。
// 1024 px 以上では、Dockview を読み込んで配置を描く（無いことの確かめが、印の文字列の取り違えで素通りしないことも見る）

// Dockview のコードだけが持つ文字列（パネルの組の要素のクラス名）。nd-factory のコードと CSS の上書きは JS にこの文字列を持たない
const DOCKVIEW_MARK = "dv-groupview";
const PANELS_MIN_WIDTH = 1024;

/** 読んだスクリプトの URL・本文・転送の大きさ（バイト）を集める */
function collectScripts(page: Page): Promise<{ url: string; text: string; bytes: number }>[] {
  const scripts: Promise<{ url: string; text: string; bytes: number }>[] = [];
  page.on("response", (response) => {
    if (response.request().resourceType() !== "script") return;
    scripts.push(
      Promise.all([response.text(), response.request().sizes()]).then(([text, sizes]) => ({ url: response.url(), text, bytes: sizes.responseBodySize })),
    );
  });
  return scripts;
}

test("4G 相当の回線で会話を開くと、1024 px 未満では Dockview のコードを読まず、1024 px 以上では読んで配置を描く", async ({ page, viewport }) => {
  test.setTimeout(120_000);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const world = newWorld();
  pushLines(world, [humanLine(1)]);
  await serveLocal(page, world);
  const pending = collectScripts(page);
  await throttle(page);
  await signIn(page, urlOf());
  await expect(page.locator("main .nd-chat-flow").first()).toContainText("発言 1", { timeout: 60_000 });
  const paneled = viewport!.width >= PANELS_MIN_WIDTH;
  if (paneled) await expect(page.locator(".nd-panels .dv-groupview").first()).toBeVisible();
  const scripts = await Promise.all(pending);
  const withDockview = scripts.filter((script) => script.text.includes(DOCKVIEW_MARK));
  const bytes = scripts.reduce((sum, script) => sum + script.bytes, 0);
  test.info().annotations.push({ type: "読んだ JS（gzip のバイト）", description: `${bytes}（Dockview を含む束ね: ${withDockview.map((s) => s.url).join(", ") || "無し"}）` });
  if (paneled) {
    expect(withDockview).not.toHaveLength(0);
  } else {
    expect(withDockview.map((script) => script.url)).toEqual([]);
    await expect(page.locator(".nd-panels")).toHaveCount(0);
  }
});
