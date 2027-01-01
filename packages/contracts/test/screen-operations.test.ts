import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { documentOf } from "../scripts/docs-fragments.ts";
import { OPERATIONS } from "../src/operations/index.ts";

// 受け入れ条件 26・I14: ルートの文書のページ一覧の表と、スキーマの正本の操作の一覧の対応を、正本の側から照らす。
// フロントの側の型の絞り（RouteClient<R>）は apps/web/test/route-client.test.ts が見る
// まとめの文書は次の版上げまで古いことがあるので、断片から読む
const DOCS = fileURLToPath(new URL("../../../docs/nd-factory", import.meta.url));

// フロントが受け持つ機能（web-routes.md のページ一覧の F1〜F20・F27・F28・F30・F31・F33・F34・F35・F37・F38・F39・F40・F43・F44・F46・F47・F49。F27・F28 は R17 の手元の会話、F30 は R2 と R17 の新しいセッション、
// F31 は R17 のセッションのキュー、F33 は R20 のコマンド 1 つの登録、F34 は R19 の NDF の認証、F35 は R19 の使用するチーム、F37 は R17 の最初の 1 件の案内、F38 は R22 の文書ビューア、F39 は R23 の ndf設定、F40 は R19 の開発コンテナの一覧、F43 は R14 と R24 の ndf-home のリポジトリとテーマと、R2 のミッションモードのテーマの続き、F44 は R9 と R14 のシークレット、F46 は R2 の枠が読むフィーチャートグル、F47 は R26 の SaaS 管理、F49 は R17・R19・R28 のローカル検証環境）
// スプリントとレーンと一緒にやめた機能（#632）と、推論の手段と一緒に廃した F17（#1226）
const RETIRED = ["F9", "F10", "F13", "F17"];
// F24（オーガナイザー）は、API を作る #10 までページを持たない
const SCREEN_FEATURES = [...Array.from({ length: 20 }, (_, i) => `F${i + 1}`).filter((f) => !RETIRED.includes(f)), "F27", "F28", "F30", "F31", "F33", "F34", "F35", "F37", "F38", "F39", "F40", "F43", "F44", "F46", "F47", "F49"];

type ScreenRow = { route: string; features: string[]; operations: string[] };

// 「読む・書く API の操作」の列を「・」で区切って読む。コードの書式の操作 1 つでない書き方も捨てずに返し、スキーマの正本との照らし合わせで落とす
function operationsOf(cell: string): string[] {
  // API を呼ばないルート（R30 のヘルプ）
  if (cell.startsWith("API を呼ばない")) return [];
  return cell.split("・").map((part) => /^`([^`]+)`$/.exec(part)?.[1] ?? `読めない書き方: ${part}`);
}

// ページ一覧の表の行（| R1 `/signin` | ページ | 機能 | 読む・書く API の操作 | …）を読む
function screenRows(doc: string): ScreenRow[] {
  return [...doc.matchAll(/^\| (R\d+) `[^`]+` \| [^|]+ \| ([^|]+) \| ([^|]+) \|/gm)].map((m) => ({
    route: m[1] ?? "",
    // 「—」は、API を呼ばないルート（R30 のヘルプ）
    features: (m[2] ?? "").trim().split("・").filter((f) => f !== "—"),
    operations: operationsOf((m[3] ?? "").trim()),
  }));
}

const FEATURES_BY_NAME = new Map<string, readonly string[]>(OPERATIONS.map((op) => [op.name, op.features]));

// 行の操作のうち、スキーマの正本の操作の一覧に無いもの（読めなかった書き方を含む）
const unknownOperations = (row: ScreenRow): string[] => row.operations.filter((name) => !FEATURES_BY_NAME.has(name));

// 行の「機能」の列の機能のうち、その行の操作のどれの features にも無いもの
function uncovered(row: ScreenRow): string[] {
  const covered = new Set(row.operations.flatMap((name) => FEATURES_BY_NAME.get(name) ?? []));
  return row.features.filter((f) => !covered.has(f));
}

const ROWS = screenRows(documentOf(DOCS, "detail/web-routes"));

describe("ページ一覧の表とスキーマの正本の操作の対応", () => {
  // 操作の件数は書かない。操作を足すたびに同じ行を変えることになり、並行の変更が衝突する（#2938）。足した経緯は Git の履歴が持つ
  it("ページ一覧の表から、今あるルートの行をすべて読む", () => {
    expect(ROWS.map((r) => r.route)).toEqual(["R1", "R2", "R6", "R9", "R14", "R16", "R17", "R18", "R19", "R20", "R22", "R23", "R24", "R25", "R26", "R27", "R28", "R29", "R30", "R31"]);
  });

  it("どの行の操作も、読み落とさずに読め、スキーマの正本の操作の一覧にある", () => {
    expect(ROWS.flatMap((r) => unknownOperations(r).map((name) => `${r.route} ${name}`))).toEqual([]);
  });

  it.each([
    ["スキーマの正本に無い操作", "`teams.get`・`nowhere.get`", ["nowhere.get"]],
    ["操作の名前の形でない名前", "`teams.get`・`teams-get`", ["teams-get"]],
    ["コードの書式の無い操作", "`teams.get`・teams.list", ["読めない書き方: teams.list"]],
    ["区切りの違う操作", "`teams.get`、`teams.list`", ["読めない書き方: `teams.get`、`teams.list`"]],
    ["空の列", " ", ["読めない書き方: "]],
  ])("操作の列に%sがあると、読み飛ばさずに一覧に無い操作として出す", (_, cell, unknown) => {
    const [row] = screenRows(`| R1 \`/x\` | ページ | F1 | ${cell} | 読めない |`);
    if (row === undefined) throw new Error("行を読めていない");
    expect(unknownOperations(row)).toEqual(unknown);
  });

  it("やめた機能を除く F1〜F20・F27・F28・F30・F31・F33・F34・F35・F37・F38・F39・F40・F43・F44・F46・F47・F49 のそれぞれが、1 つ以上のルートに挙がる", () => {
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
