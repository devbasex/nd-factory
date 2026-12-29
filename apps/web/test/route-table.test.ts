// @vitest-environment node
import { CONNECTOR_RETURN_PATH } from "@nd-factory/contracts/connectors";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { describe, expect, it } from "vitest";
import { parseScreensTable, readScreensDoc, renderRouteOperations } from "../scripts/build-route-operations.ts";
import { ROUTE_OPERATIONS } from "../src/routes/route-operations.generated.ts";
import { isMapPath, matchReturn, movedPath, movedProjectsPath, projectSettingsPath, ROUTES } from "../src/routes/route-table.ts";

// 期待する一覧は fixtures/route-table/ に 1 件 1 ファイルで置き、ここで集める。足すときはファイルを置き、このファイルを変えない（#1915）
// - routes/<ルートの ID>.json: ルートの path
// - r17-operations/<並びの番号>-<領域>.json: R17 の操作。番号の順につなぐ
// - operations-without-route/<領域>.json: ルートに載せない利用者の操作と、その理由
const inNameOrder = <T>(files: Record<string, T>): [string, T][] =>
  Object.entries(files)
    .map(([path, value]): [string, T] => [path.slice(path.lastIndexOf("/") + 1, -".json".length), value])
    .toSorted(([a], [b]) => a.localeCompare(b, "en", { numeric: true }));
const EXPECTED_ROUTES = inNameOrder(import.meta.glob<{ path: string }>("./fixtures/route-table/routes/*.json", { eager: true, import: "default" })).map(([id, { path }]) => [id, path]);
const R17_OPERATIONS = inNameOrder(import.meta.glob<string[]>("./fixtures/route-table/r17-operations/*.json", { eager: true, import: "default" })).flatMap(([, operations]) => operations);
const WITHOUT_ROUTE = inNameOrder(import.meta.glob<{ reason: string; operations: string[] }>("./fixtures/route-table/operations-without-route/*.json", { eager: true, import: "default" })).flatMap(([, { operations }]) => operations);

const url = (path: string) => new URL(path, "https://app.example.com");

describe("ミッションの証明を断った答えの URL（操作の表の missionClosed）", () => {
  it("どの操作の URL も、ルートマップにあるページを指す", () => {
    const paths = OPERATIONS.flatMap((op) => (op.missionClosed === null ? [] : [op.missionClosed.path]));
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths) expect(isMapPath(url(path.replace(/\{[a-z_]+\}/g, "x")).pathname), path).toBe(true);
  });
});

describe("matchReturn", () => {
  it("5 つの戻り先を見分ける", () => {
    expect(matchReturn(url("/?code=a&state=b"))).toBe("return:signin");
    expect(matchReturn(url("/me/logins/return?code=a&state=b"))).toBe("return:link");
    expect(matchReturn(url("/github/return?code=a&state=b"))).toBe("return:github");
    expect(matchReturn(url(`${CONNECTOR_RETURN_PATH}?code=a&state=b`))).toBe("return:connector");
    expect(matchReturn(url("/signed-out"))).toBe("return:signout");
  });
  it("code か state の片方だけの / は戻り先でない", () => {
    expect(matchReturn(url("/?code=a"))).toBeNull();
    expect(matchReturn(url("/?state=b"))).toBeNull();
    expect(matchReturn(url("/me?code=a&state=b"))).toBeNull();
  });
  it("IdP か Cognito が断った error 付きの / もサインインの戻り。state の無いものは戻り先でない（#1157）", () => {
    expect(matchReturn(url("/?error=access_denied&state=b"))).toBe("return:signin");
    expect(matchReturn(url("/?error=access_denied"))).toBeNull();
  });
  it("code 付きの /signed-out はサインアウトの戻り", () => {
    expect(matchReturn(url("/signed-out?code=a&state=b"))).toBe("return:signout");
  });
});

describe("ルートマップの表", () => {
  it("期待するルートのすべてを、ルートの文書の path で持つ", async () => {
    const doc = readScreensDoc();
    const documented = [...doc.matchAll(/^\| (R\d+) `([^`]+)` \|/gm)].map((m) => [m[1], m[2]]);
    expect(documented).toEqual(EXPECTED_ROUTES);
    expect(ROUTES.map((r) => [r.id, r.path])).toEqual(documented);
  });
  it("R17 は手元の会話の path で、期待する操作をその順に持つ", () => {
    const route = ROUTES.find((r) => r.id === "R17");
    expect(route?.path).toBe("/m/:machineId/c/:containerId/sessions/:sessionId");
    expect(route?.operations).toEqual(R17_OPERATIONS);
    expect(isMapPath("/m/mch_1/c/dev-0/sessions/organizer-1")).toBe(true);
  });
  it("ページの path だけをルートマップの path と判定する", () => {
    expect(isMapPath("/p/prj_1/approvals/apr_1")).toBe(true);
    expect(isMapPath("/approvals")).toBe(true);
    expect(isMapPath("/p/prj_1/docs")).toBe(true);
    expect([isMapPath("/help"), isMapPath("/help/setup-manual"), isMapPath("/help/a/b")]).toEqual([true, true, false]);
    expect(isMapPath("/nowhere")).toBe(false);
    expect(isMapPath("/signed-out")).toBe(false);
    expect(isMapPath("/me/machines")).toBe(true);
    // やめたルートの古い URL もページの path として受け、移す先へ送る
    expect(isMapPath("/t/team_1/usage")).toBe(true);
    expect(isMapPath("/p/prj_1/settings")).toBe(true);
    expect(isMapPath("/p/prj_1/sprints/spr_1")).toBe(true);
  });
  it("ページの操作は、どれもスキーマの正本の操作の一覧にある", () => {
    const known = new Set<string>(OPERATIONS.map((op) => op.name));
    const used = ROUTES.flatMap((r) => r.operations);
    expect(used.length).toBeGreaterThan(0);
    expect(used.filter((name) => !known.has(name))).toEqual([]);
  });
  it("利用者が呼ぶ操作は、理由を書いて外したもののほかは、どれもどこかのページにある", () => {
    const used = new Set(ROUTES.flatMap((r) => r.operations));
    const missing = OPERATIONS.filter((op) => op.endpoint === "user" && !used.has(op.name)).map((op) => op.name);
    expect(missing.toSorted()).toEqual(WITHOUT_ROUTE.toSorted());
  });
});

describe("やめたルートの古い URL（#621・#632）", () => {
  const TEAMS = new Map([["prj_1", "team_1"]]);
  it("チームの古い URL は、設定の「チーム」の項目へ移し、検索の値を残す", () => {
    expect(movedPath("/t/team_1/execution", "", TEAMS)).toEqual({ to: "/t/team_1" });
    expect(movedPath("/t/team_1/usage", "?notice=n_1", TEAMS)).toEqual({ to: "/t/team_1?notice=n_1&item=usage" });
    expect(movedPath("/t/team_1/audit/", "", null)).toEqual({ to: "/t/team_1?item=audit" });
  });
  // docs/nd-factory/project-settings.md の「前の URL とリンク」の表の行。残りの行（R8・R3〜R5）は、次の 2 つのテストが見る
  it.each([
    ["/t/team_1", "?item=projects", "/projects?team=team_1"],
    ["/t/team_1", "?item=projects&project=prj_1", "/p/prj_1/settings"],
    ["/t/team_1", "?item=projects&new=1", "/projects?team=team_1&new=1"],
    ["/t/team_1/projects/new", "", "/projects?team=team_1&new=1"],
    // ほかの検索の値は残す
    ["/t/team_1/", "?notice=n_1&item=projects", "/projects?team=team_1&notice=n_1"],
    ["/t/team_1", "?item=projects&project=prj_1&notice=n_1&notice=n_2", "/p/prj_1/settings?notice=n_1&notice=n_2"],
    ["/t/team_1", "?item=projects&new=1&notice=n_1", "/projects?team=team_1&new=1&notice=n_1"],
    ["/t/team_1/projects/new/", "?notice=n_1", "/projects?team=team_1&new=1&notice=n_1"],
  ])("「チーム」の中にあったプロジェクトの URL %s%s は、一覧を読むのを待たずに %s へ移す（#2323）", (path, search, to) => {
    expect(movedProjectsPath(path, search)).toBe(to);
    expect(movedPath(path, search, null)).toEqual({ to });
  });
  it("「チーム」のほかの項目と、招待のリンクは移さない（#2323）", () => {
    for (const search of ["", "?item=members", "?project=prj_1", "?new=1", "?item=projects&invitation=inv_1"]) expect(movedProjectsPath("/t/team_1", search), search).toBeNull();
    expect(movedProjectsPath("/p/prj_1/settings", "?item=projects")).toBeNull();
  });
  it("プロジェクトの設定の URL（やめた R8 と同じ path）は、移さずに R28 として開く（#2316）", () => {
    for (const teams of [TEAMS, null]) expect(movedPath("/p/prj_1/settings", "?notice=n_1", teams)).toBeNull();
    expect(ROUTES.find((r) => r.id === "R28")?.path).toBe("/p/:projectId/settings");
    expect(projectSettingsPath("prj_1")).toBe("/p/prj_1/settings");
  });
  it("プロジェクトのページの古い URL は、ヘッダーのチームをそのプロジェクトのチームに替えて、セッションの一覧へ移す（#632）", () => {
    for (const path of ["/p/prj_1", "/p/prj_1/", "/p/prj_1/start", "/p/prj_1/sprints/spr_1"]) {
      expect(movedPath(path, "?notice=n_1", TEAMS), path).toEqual({ to: "/?notice=n_1", teamId: "team_1" });
    }
    expect(movedPath("/p/prj_1", "", null)).toBe("waiting");
    expect(movedPath("/p/prj_9", "", TEAMS)).toEqual({ to: "/" });
    // 承認の詳細は今のページなので移さない
    expect(movedPath("/p/prj_1/approvals/apr_1", "", TEAMS)).toBeNull();
  });
  it("今の URL と、知らない URL は移さない", () => {
    expect(movedPath("/t/team_1", "", TEAMS)).toBeNull();
    expect(movedPath("/me", "", TEAMS)).toBeNull();
    expect(movedPath("/nowhere", "", TEAMS)).toBeNull();
  });
});

const HEAD = "## ページ一覧\n\n| HTTP のルート | ページ | 読む・書く API の操作 |\n| --- | --- | --- |\n";
// 今のルートの行。drop の行を抜く
const IDS = EXPECTED_ROUTES.map(([id]) => id);
const rows = (drop?: string) =>
  IDS.filter((id) => id !== drop)
    .map((id) => `| ${id} \`/x\` | ページ | （IdP へ移る） \`a.get\` と \`/\` |`)
    .join("\n");

describe("ルートと操作の対応の生成", () => {
  it("実のルートの文書から期待するルートのすべてを読み、コミットした生成物と一致する", async () => {
    const map = parseScreensTable(readScreensDoc());
    expect([...map.keys()]).toEqual(IDS);
    expect(Object.fromEntries(map)).toEqual(ROUTE_OPERATIONS);
  });
  it("コードの書式のうち操作の名前の形だけを読む", () => {
    expect(parseScreensTable(HEAD + rows()).get("R1")).toEqual(["a.get"]);
  });
  it("見出しの違いと、R19 の行が無い表は失敗する", () => {
    expect(() => parseScreensTable((HEAD + rows()).replace("読む・書く API の操作", "操作"))).toThrow("読む・書く API の操作");
    expect(() => parseScreensTable(HEAD + rows("R19"))).toThrow("R19");
  });
  it("同じ入力で同じ出力", () => {
    const map = parseScreensTable(HEAD + rows());
    expect(renderRouteOperations(map)).toBe(renderRouteOperations(map));
  });
});
