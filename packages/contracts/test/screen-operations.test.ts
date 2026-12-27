import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { documentOf } from "../scripts/docs-fragments.ts";
import { OPERATIONS } from "../src/operations/index.ts";

// 受け入れ条件 26・I14: ルートの文書のページ一覧の表と、スキーマの正本の操作の一覧の対応を、正本の側から照らす。
// フロントの側の型の絞り（RouteClient<R>）は apps/web/test/route-client.test.ts が見る
// まとめの文書は次の版上げまで古いことがあるので、断片から読む
const DOCS = fileURLToPath(new URL("../../../docs/nd-factory", import.meta.url));

// フロントが受け持つ機能（web-routes.md のページ一覧の F1〜F20・F27・F28・F30・F31・F33・F34・F35・F38・F39・F40・F43・F44・F46・F47・F49。F27・F28 は R17 の手元の会話、F30 は R2 と R17 の新しいセッション、
// F31 は R17 のセッションのキュー、F33 は R20 のコマンド 1 つの登録、F34 は R19 の NDF の認証、F35 は R19 の使用するチーム、F38 は R22 の文書ビューア、F39 は R23 の ndf設定、F40 は R19 の開発コンテナの一覧、F43 は R14 と R24 の ndf-home のリポジトリとテーマと、R2 のミッションモードのテーマの続き、F44 は R9 と R14 のシークレット、F46 は R2 の枠が読むフィーチャートグル、F47 は R26 の SaaS 管理、F49 は R17・R19・R28 のローカル検証環境）
// スプリントとレーンと一緒にやめた機能（#632）と、推論の手段と一緒に廃した F17（#1226）
const RETIRED = ["F9", "F10", "F13", "F17"];
// F24（オーガナイザー）は、API を作る #10 までページを持たない
const SCREEN_FEATURES = [...Array.from({ length: 20 }, (_, i) => `F${i + 1}`).filter((f) => !RETIRED.includes(f)), "F27", "F28", "F30", "F31", "F33", "F34", "F35", "F38", "F39", "F40", "F43", "F44", "F46", "F47", "F49"];

type ScreenRow = { route: string; features: string[]; operations: string[] };

// ページ一覧の表の行（| R1 `/signin` | ページ | 機能 | 読む・書く API の操作 | …）を読む
function screenRows(doc: string): ScreenRow[] {
  return [...doc.matchAll(/^\| (R\d+) `[^`]+` \| [^|]+ \| ([^|]+) \| ([^|]+) \|/gm)].map((m) => ({
    route: m[1] ?? "",
    // 「—」は、API を呼ばないルート（R30 のヘルプ）
    features: (m[2] ?? "").trim().split("・").filter((f) => f !== "—"),
    operations: [...(m[3] ?? "").matchAll(/`([a-z_]+\.[a-z_]+)`/g)].map((o) => o[1] ?? ""),
  }));
}

const FEATURES_BY_NAME = new Map<string, readonly string[]>(OPERATIONS.map((op) => [op.name, op.features]));

// 行の「機能」の列の機能のうち、その行の操作のどれの features にも無いもの
function uncovered(row: ScreenRow): string[] {
  const covered = new Set(row.operations.flatMap((name) => FEATURES_BY_NAME.get(name) ?? []));
  return row.features.filter((f) => !covered.has(f));
}

const ROWS = screenRows(documentOf(DOCS, "detail/web-routes"));

describe("ページ一覧の表とスキーマの正本の操作の対応", () => {
  it("19 本のルートの行を読み、フロントが呼ぶ 190 の操作はどれもスキーマの正本の操作の一覧にある（読み込みで落ちない）", () => {
    // 設定を 3 区分にまとめ、R8・R10〜R13 を R9 へ移した（#621）。R3〜R5 はやめた（#632）。R18 はセットアップ（#630）、R20 はマシンの登録（#668）、R25 は過去のセッション（#991）。R17・R24 にエディターの開閉を足した（#682）。R17 に動いているセッションへシークレットを渡す操作を足した（#1440）。R14 に ndf-home の候補を読む操作を足した（#1595）。R17 に進捗パネルから AI の会話の履歴を読む操作を足した（#1458）。R24 のテーマのページから、書く前の差分と伝える・文書に書くの 3 つの操作を外した（#1596）。R2 に自分に効くフィーチャートグルを読む操作を足した。R17 に GitHub への書き込みの依頼を読む・答える 2 つの操作と、出せなかった行を閉じる操作（#2044）を足した。R17 に設定の案を読む・確定する・元に戻す操作を足した（#1934）。R17 の設定の案のカードに、R9 と同じ GitHub App の導入の 4 つの操作を足した（#1980）。R14 に設定の控えの状態を読む・上書きする 2 つの操作を足した（#2121）。R14 に控えから取り込みの案を作る・取り込みを終える 2 つの操作を足した（#2192）。R17 に手元の Chrome への接続を読む・開く・延ばす・切る 4 つの操作を足した（#2265）。R2 に会話の量の上限の延長に答える操作を足した（#2335）。R19 に別の PC での再開を PC ごとに切り替える操作を足した（#2251）。R26 は SaaS 管理（#1752）。R27・R28 は設定の「プロジェクト」（#2316）で、操作は R9 と同じものだけを使う。R29 は PC の Chrome の接続専用のページ（#2493）で、セッションの名前だけを読む操作を足した。R17 のシークレットの入力のカードに、接続の確認を頼む・結果を読む 2 つの操作を足した（#2550）。R17 から設定の案を元に戻す操作を外した（#2541）。R17 の進捗に、計画に無い自分の Issue / チケットを読む操作と、計画に入れる操作を足した（#2616）。R17 に、別のセッションへ渡せなかった文を閉じる操作を足した（#1983）。R26 に開発者モードの一覧と切り替えの 2 つの操作を足した（#2653）。R26 に機能の使われ方を読む操作を足した（#2633）。R19 に PC を休ませる・戻す 2 つの操作を、R2 に戻す操作を足した（#1924）。R17・R19・R28 に、ローカル検証環境を読む・開く・動かす・止める・消す 5 つの操作を足した（#2905）。R28 にサブリポジトリの巡回を読む・変える 2 つの操作を足した（#2841）。R17 にターミナルを開く・閉じる 2 つの操作を足した（#2048）
    expect(ROWS.map((r) => r.route)).toEqual(["R1", "R2", "R6", "R9", "R14", "R16", "R17", "R18", "R19", "R20", "R22", "R23", "R24", "R25", "R26", "R27", "R28", "R29", "R30"]);
    const used = new Set(ROWS.flatMap((r) => r.operations));
    expect(used.size).toBe(190);
    expect([...used].filter((name) => !FEATURES_BY_NAME.has(name))).toEqual([]);
  });

  it("やめた機能を除く F1〜F20・F27・F28・F30・F31・F33・F34・F35・F38・F39・F40・F43・F44・F46・F47・F49 のそれぞれが、1 つ以上のルートに挙がる", () => {
    const listed = new Set(ROWS.flatMap((r) => r.features));
    expect(SCREEN_FEATURES.filter((f) => !listed.has(f))).toEqual([]);
    expect([...listed].filter((f) => !SCREEN_FEATURES.includes(f))).toEqual([]);
  });

  it("どの行も、「機能」の列の機能を、その行の操作の機能（features）が覆う", () => {
    expect(ROWS.flatMap((r) => uncovered(r).map((f) => `${r.route} ${f}`))).toEqual([]);
  });

  it("ある機能の操作を行から消すと、その行の対応の無い機能に出る", () => {
    const r6 = ROWS.find((r) => r.route === "R6");
    if (r6 === undefined) throw new Error("R6 の行が無い");
    // R6 の F12（承認と差し戻し）を受け持つ操作を消す
    const without = { ...r6, operations: r6.operations.filter((name) => !(FEATURES_BY_NAME.get(name) ?? []).includes("F12")) };
    expect(without.operations.length).toBeLessThan(r6.operations.length);
    expect(uncovered(without)).toEqual(["F12"]);
  });
});
