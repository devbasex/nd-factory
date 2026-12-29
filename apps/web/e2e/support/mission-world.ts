import themesGetDoc from "@nd-factory/contracts/generated/dummy/themes.get.json" with { type: "json" };
import themesListDoc from "@nd-factory/contracts/generated/dummy/themes.list.json" with { type: "json" };
import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json" with { type: "json" };
import { listOf, type LocalWorld, newWorld, sessionRow } from "./local-server.ts";

// ミッションのセッション（#1596）と、その GitHub への書き込みの依頼（#1597）の作り物の世界。
// mission-pages.spec.ts・github-requests.spec.ts と、フロントの全体を描く単体テスト（apps/web/test/mission-app.test.tsx）が使う。値はどれも作り物

type Row = Record<string, unknown>;

export const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
export const SOLO = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";
export const WORK = "prj_01935b4e-7c2a-7d10-8f3e-00000000a102";
export const SESSION = "ses_01935b4e-7c2a-7d10-8f3e-00000000e431";
/** 会話ができたミッションのセッションの URL */
export const TALK = `/m/${MACHINE}/c/${SESSION}/sessions/claude-1`;
export const THEMES = themesListDoc.normal[0]!;

/** ミッションのセッションのコンテナの行 */
export const missionRow = (over: Row = {}): Row => ({
  machine_id: MACHINE,
  session_id: SESSION,
  project_id: WORK,
  repository: "acme/ndf-home",
  branch: null,
  name: "来期の方針",
  short_id: null,
  repository_facts: null,
  continued_run: null,
  dismissed_runs: [],
  dismissed_items: [],
  consultation: { theme_id: "thm_01935b4e-7c2a-7d10-8f3e-00000000c431", web: false, mission: true, push: null },
  state: "running",
  step: null,
  problem: null,
  unsaved: null,
  created_at: "2026-01-02T23:00:00.000Z",
  updated_at: "2026-01-02T23:59:00.000Z",
  ...over,
});
export const missionTalk = (over: Row = {}): Row => sessionRow({ container_id: SESSION, place: { name: "ndf-home" }, session_id: "claude-1", ...over });

/** ndf-home を登録した人の世界。始めたミッションのセッションは無い */
export function homeWorld(): LocalWorld {
  const world = newWorld({ session: null });
  world.replies = {
    "users.get": { ok: true, item: { ...usersGetDoc.normal[0]!.item, work_project_id: WORK } },
    "teams.list": listOf([{ team_id: SOLO, name: "acme-dev", my_role: "owner", solo: true }]),
    "projects.list": listOf([{ project_id: WORK, team_id: SOLO, name: "ndf-home", shared_document_repository: null }]),
    "repositories.list": listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a202", project_id: WORK, github_repo: "acme/ndf-home", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["."] }]),
    "session_containers.list": listOf([]),
    "themes.list": THEMES,
    "themes.get": themesGetDoc.normal[0],
    "local_inputs.list": listOf([]),
  };
  return world;
}

/** ミッションのセッションの会話ができたことにする */
export function talkBegins(world: LocalWorld): LocalWorld {
  world.replies["session_containers.list"] = listOf([missionRow()]);
  world.session = missionTalk();
  return world;
}

/** ミッションのセッションの会話がある世界。flags は On のフィーチャートグル */
export function missionWorld(flags: readonly string[] = ["onboarding", "mission_scenarios"]): LocalWorld {
  const world = talkBegins(homeWorld());
  world.replies["feature_flags.get"] = { ok: true, item: { flags: flags.map((name) => ({ name, on: true })) } };
  world.replies["local_inputs.create"] = { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e813" } };
  return world;
}

/** GitHub への書き込みの依頼。over を渡さなければ、リポジトリへの書き込みの許可を頼む行 */
export const requestRow = (over: Row = {}): Row => ({
  machine_id: MACHINE,
  session_id: SESSION,
  request_id: "01935b4e-7c2a-7d10-8f3e-00000000f501",
  repository: "acme/api",
  visibility: "private",
  publication: null,
  state: "asked",
  url: null,
  problem: null,
  dismissed: false,
  created_at: "2026-01-03T00:00:00.000Z",
  updated_at: "2026-01-03T00:00:00.000Z",
  ...over,
});
/** 公開のリポジトリへ Issue を出す依頼 */
export const publicationRow = (over: Row = {}): Row =>
  requestRow({ request_id: "01935b4e-7c2a-7d10-8f3e-00000000f502", repository: "acme/oss-kit", visibility: "public", publication: { action: "issue", title: "README の手順が古い", body: "「使い方」のコマンドが動きません。\n" }, ...over });

/** 答えると依頼の行の状態が変わる世界 */
export function requestsWorld(rows: Row[]): LocalWorld {
  const world = missionWorld();
  const stateOf = ({ decision, read }: Row) => ({ posted: "sent", not_posted: "asked", deny: "denied" })[String(decision)] ?? (read === null ? "allowed" : "sending");
  // 返す行は写しにする。jsdom のテストは返した値をそのままフロントへ渡すので、元の行を返すと、後の変更がフロントの持つ値まで変える
  const change = (item: Row, over: Row) => ({ ok: true, item: { ...Object.assign(rows.find((row) => row["request_id"] === item["request_id"])!, over) } });
  world.replies["github_requests.list"] = () => listOf(rows.map((row) => ({ ...row })));
  world.replies["github_requests.answer"] = (item: Row) => change(item, { state: stateOf(item), problem: null, ...(item["read"] === null ? {} : { publication: (item["read"] as Row)["publication"] }) });
  world.replies["github_requests.dismiss"] = (item: Row) => change(item, { dismissed: true });
  return world;
}
