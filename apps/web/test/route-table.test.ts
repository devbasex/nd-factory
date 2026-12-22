// @vitest-environment node
import { readFile } from "node:fs/promises";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { describe, expect, it } from "vitest";
import { parseScreensTable, renderRouteOperations, SCREENS_DOC } from "../scripts/build-route-operations.ts";
import { ROUTE_OPERATIONS } from "../src/routes/route-operations.generated.ts";
import { isMapPath, matchReturn, movedPath, ROUTES } from "../src/routes/route-table.ts";

const url = (path: string) => new URL(path, "https://app.example.com");

describe("matchReturn", () => {
  it("4 つの戻り先を見分ける", () => {
    expect(matchReturn(url("/?code=a&state=b"))).toBe("return:signin");
    expect(matchReturn(url("/me/logins/return?code=a&state=b"))).toBe("return:link");
    expect(matchReturn(url("/github/return?code=a&state=b"))).toBe("return:github");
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

describe("画面マップの表", () => {
  it("14 本（過去のセッションの R25 を足した後。R3〜R5・R7・R8・R10〜R13・R15・R21 は欠番）を、画面の文書の path で持つ", async () => {
    const doc = await readFile(SCREENS_DOC, "utf8");
    const documented = [...doc.matchAll(/^\| (R\d+) `([^`]+)` \|/gm)].map((m) => [m[1], m[2]]);
    expect(documented).toHaveLength(14);
    expect(ROUTES.map((r) => [r.id, r.path])).toEqual(documented);
  });
  it("R17 は手元の会話の path で、nd ランタイムの更新と、会話を読む 3 つと問いに答える 3 つと、セッションのコンテナの 5 つと、渡すシークレットを読む操作と動いているセッションへ渡す操作と、セッションのキューを読む操作と順番待ちの並び順を変える操作と実行の会話を読む操作と、エディターを開く・閉じる 2 つと、GitHub への書き込みの依頼を読む・答える 2 つと、開始のページが読む Issue の候補と ndf-home のテーマと、設定の案の 3 つと、承認の 4 つの操作を持つ", () => {
    const route = ROUTES.find((r) => r.id === "R17");
    expect(route?.path).toBe("/m/:machineId/c/:containerId/sessions/:sessionId");
    expect(route?.operations).toEqual([
      "machines.list",
      "machine_runtime.update",
      "themes.list",
      "local_sessions.list",
      "local_messages.list",
      "local_inputs.list",
      "local_inputs.create",
      "local_input_images.create",
      "local_inputs.withdraw",
      "local_inputs.interrupt",
      "session_containers.list",
      "session_containers.stop",
      "session_containers.resume",
      "session_containers.restart",
      "session_containers.rename",
      "session_containers.delete",
      "session_secrets.list",
      "session_secrets.give",
      "session_clouds.list",
      "session_queues.list",
      "session_queue_order.update",
      "run_talk_messages.list",
      "session_editors.open",
      "session_editors.close",
      "session_editors.extend",
      "github_requests.list",
      "github_requests.answer",
      "issue_candidates.list",
      "setting_plans.list",
      "setting_plans.apply",
      "setting_plans.revert",
      "approvals.list",
      "approvals.get",
      "approvals.answer",
      "notices.mark_read",
    ]);
    expect(isMapPath("/m/mch_1/c/dev-0/sessions/organizer-1")).toBe(true);
  });
  it("画面の path だけを画面マップの path と判定する", () => {
    expect(isMapPath("/p/prj_1/approvals/apr_1")).toBe(true);
    expect(isMapPath("/approvals")).toBe(true);
    expect(isMapPath("/p/prj_1/docs")).toBe(true);
    expect(isMapPath("/nowhere")).toBe(false);
    expect(isMapPath("/signed-out")).toBe(false);
    expect(isMapPath("/me/machines")).toBe(true);
    // やめたルートの古い URL も画面の path として受け、移す先へ送る
    expect(isMapPath("/t/team_1/usage")).toBe(true);
    expect(isMapPath("/p/prj_1/settings")).toBe(true);
    expect(isMapPath("/p/prj_1/sprints/spr_1")).toBe(true);
  });
  it("画面の操作は、どれもスキーマの正本の操作の一覧にある", () => {
    const known = new Set<string>(OPERATIONS.map((op) => op.name));
    const used = ROUTES.flatMap((r) => r.operations);
    expect(used.length).toBeGreaterThan(0);
    expect(used.filter((name) => !known.has(name))).toEqual([]);
  });
  it("利用者が呼ぶ操作は、どれもどこかの画面にある", () => {
    const used = new Set(ROUTES.flatMap((r) => r.operations));
    const missing = OPERATIONS.filter((op) => op.endpoint === "user" && !used.has(op.name)).map((op) => op.name);
    // 画面を持たないのは、オーガナイザー専用の委任だけが呼べる起票の依頼（人が呼ぶと 403）と、サービスが立てる AI の操作である。
    // サービスが立てる AI の操作の画面は、AI を動かす課題（#10）がセッションの形で作り直す（web-routes.md の「画面マップ」）。
    // ミッションのセッションを始める操作は、テーマのページ（R24）と「新しいセッション」が呼ぶ。セッションのエディターを開く・閉じる 2 つは、会話（R17）のエディターのパネルが呼ぶ（#682）。
    // 書く前の差分・push・既存のプロジェクトへ伝えるの 3 つは、テーマのページの相談の欄を #1596 でやめて呼ぶ所が無い。API から外すまでの間だけ、ここに挙げる
    const leftover = ["consultations.push", "consultations.hand", "consultation_diffs.list"];
    expect(missing.filter((name) => (name.startsWith("consultation") && !leftover.includes(name)) || name.startsWith("session_editors."))).toEqual([]);
    // SaaS 管理の操作（#1751）は、SaaS 管理ページ（R26）の Issue がルートに載せる（docs/nd-factory/feature-toggles.md の「作るときの形」）
    const saas = missing.filter((name) => /^saas_/.test(name));
    expect(saas.toSorted()).toEqual(["saas_audit_records.list", "saas_flags.list", "saas_flags.update", "saas_owners.add", "saas_owners.list", "saas_owners.remove"]);
    const outside = missing.filter((name) => name !== "issue_requests.create" && !leftover.includes(name) && !saas.includes(name));
    expect(missing).toContain("issue_requests.create");
    expect(outside.filter((name) => !/^organizer(s|_messages)\./.test(name))).toEqual([]);
    expect(outside).toHaveLength(8);
  });
});

describe("やめたルートの古い URL（#621・#632）", () => {
  const TEAMS = new Map([["prj_1", "team_1"]]);
  it("チームの古い URL は、設定の「チーム」の項目へ移し、検索の値を残す", () => {
    expect(movedPath("/t/team_1/projects/new", "", TEAMS)).toEqual({ to: "/t/team_1?item=projects&new=1" });
    expect(movedPath("/t/team_1/execution", "", TEAMS)).toEqual({ to: "/t/team_1" });
    expect(movedPath("/t/team_1/usage", "?notice=n_1", TEAMS)).toEqual({ to: "/t/team_1?notice=n_1&item=usage" });
    expect(movedPath("/t/team_1/audit/", "", null)).toEqual({ to: "/t/team_1?item=audit" });
  });
  it("プロジェクトの設定の古い URL は、プロジェクトのチームの「プロジェクト」の項目へ移す", () => {
    expect(movedPath("/p/prj_1/settings", "?notice=n_1", TEAMS)).toEqual({ to: "/t/team_1?notice=n_1&item=projects&project=prj_1" });
    // チームを引く前は待ち、見えないプロジェクトはホームへ
    expect(movedPath("/p/prj_1/settings", "", null)).toBe("waiting");
    expect(movedPath("/p/prj_9/settings", "", TEAMS)).toEqual({ to: "/" });
  });
  it("プロジェクトのページの古い URL は、ヘッダーのチームをそのプロジェクトのチームに替えて、セッションの一覧へ移す（#632）", () => {
    for (const path of ["/p/prj_1", "/p/prj_1/", "/p/prj_1/start", "/p/prj_1/sprints/spr_1"]) {
      expect(movedPath(path, "?notice=n_1", TEAMS), path).toEqual({ to: "/?notice=n_1", teamId: "team_1" });
    }
    expect(movedPath("/p/prj_1", "", null)).toBe("waiting");
    expect(movedPath("/p/prj_9", "", TEAMS)).toEqual({ to: "/" });
    // 承認の詳細は今の画面なので移さない
    expect(movedPath("/p/prj_1/approvals/apr_1", "", TEAMS)).toBeNull();
  });
  it("今の URL と、知らない URL は移さない", () => {
    expect(movedPath("/t/team_1", "", TEAMS)).toBeNull();
    expect(movedPath("/me", "", TEAMS)).toBeNull();
    expect(movedPath("/nowhere", "", TEAMS)).toBeNull();
  });
});

const HEAD = "## 画面一覧\n\n| HTTP のルート | 画面 | 読む・書く API の操作 |\n| --- | --- | --- |\n";
// 今のルートの行。drop の行を抜く
const IDS = ["R1", "R2", "R6", "R9", "R14", "R16", "R17", "R18", "R19", "R20", "R22", "R23", "R24", "R25"];
const rows = (drop?: string) =>
  IDS.filter((id) => id !== drop)
    .map((id) => `| ${id} \`/x\` | 画面 | （IdP へ移る） \`a.get\` と \`/\` |`)
    .join("\n");

describe("ルートと操作の対応の生成", () => {
  it("実の画面の文書から 14 本を読み、コミットした生成物と一致する", async () => {
    const map = parseScreensTable(await readFile(SCREENS_DOC, "utf8"));
    expect([...map.keys()]).toHaveLength(14);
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
