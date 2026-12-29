import type { Page } from "@playwright/test";
import { listOf, type LocalWorld, machineRow, newWorld, serveLocal, sessionRow } from "./local-server.ts";
import { stubNetwork } from "./network.ts";

// ndf設定（R23）の作り物の世界。ndf-settings.spec.ts と、アクションを数える単体テスト（apps/web/test/action-tasks.test.tsx の N1〜N3）が使う。
// 所有PC 1 台・リポジトリのセッション 1 つで、ユーザーの値 implement.fix_turns = 3、リポジトリの値 = 5 を持つ

export const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000c001";
export const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
export const TURNS = "implement.fix_turns";
export const LONG = "review.reviewers_that_have_a_rather_long_key_name";

export const CHANGE = "nsc_01935b4e-7c2a-7d10-8f3e-00000000f001";

export type Row = Record<string, unknown>;

export const changesOf = (changes: Row[] = [], over: Row = {}): Row => ({ ok: true, item: { machine_id: MACHINE, repository_writable: true, user_values: [{ key: TURNS, value: "3" }], user_problems: [], changes, pulls: [], ...over } });
export const pull = (over: Row = {}): Row => ({ change_id: CHANGE, repository: "acme/web", changes: [{ key: TURNS, value: "8" }], state: "open", number: 42, conflicts: [], problem: null, text: "", created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...over });
export const change = (over: Row = {}): Row => ({ change_id: CHANGE, scope: "pc", key: TURNS, value: "8", state: "pending", current: null, text: "", delivered: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...over });

export const definition = (key: string, over: Row = {}): Row => ({ key, description: "", description_en: null, unit: null, class: "normal", scopes: ["user", "pc", "repo"], pending: false, ...over });
export const value = (key: string, over: Row = {}): Row => ({ key, scope: "default", value: "null", path: null, merged: [], unused: [], ...over });

export const reading = (over: Row = {}): Row => ({
  machine_id: MACHINE,
  place: SES,
  ndf_version: "12.3.19",
  problem: null,
  definitions: [
    definition(TURNS, { description: "失敗を直す回数の上限", unit: "回", settable: true, rule: { type: "integer", minimum: 1, maximum: 9 } }),
    definition(LONG, { description: "レビューに使う AI の一覧です。長い説明でも、狭い幅でも横にはみ出さずに折り返して表示します。" }),
    definition("test.command", { class: "command", scopes: ["repo"] }),
  ],
  values: [
    value(TURNS, { scope: "repo", value: "5", path: ".ndf/config.toml", unused: [{ scope: "user", value: "3", path: "~/.config/ndf/settings/user.toml", reason: "overridden" }], after_removal: [{ removed: "user", scope: "repo", value: "5", path: ".ndf/config.toml" }, { removed: "repo", scope: "user", value: "3", path: "~/.config/ndf/settings/user.toml" }] }),
    value(LONG, { value: JSON.stringify(["codex", "kiro", "claude", "a-very-long-reviewer-name-without-any-break-in-it"]) }),
    value("test.command", { scope: "repo", value: null, omitted: "command", path: ".ndf/config.toml" }),
  ],
  unknown: [{ key: "old.key", scope: "repo", path: ".ndf/config.toml" }],
  read_at: new Date().toISOString(),
  received_at: new Date().toISOString(),
  ...over,
});

export const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";

export function ndfSettingsWorld(rows: Row[] = [reading()]): LocalWorld {
  // 自分で作成したコンテナ（dev-0）もマシンにあるが、表示する場所には出さない（#1374）
  const world = newWorld({ session: sessionRow({ container_id: SES, session_id: SES, name: "acme-web" }), machine: machineRow({ runtime_version: "0.10.0", places: [{ container_id: "dev-0", container_name: "acme-dev", state: "running", last_seen_at: "2026-01-02T00:00:00.000Z", removed_at: null }] }) });
  world.replies = {
    "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]),
    "projects.list": listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null }]),
    "repositories.list": listOf([
      { repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a021", project_id: PROJECT, github_repo: "acme/web", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] },
      { repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a022", project_id: PROJECT, github_repo: "acme/api", primary: false, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] },
    ]),
    "session_containers.list": listOf([
      {
        machine_id: MACHINE,
        session_id: SES,
        project_id: PROJECT,
        repository: "acme/web",
        branch: null,
        state: "running",
        step: null,
        problem: null,
        unsaved: null,
        name: "フロントの直し",
        short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [],
        consultation: null,
        created_at: "2026-01-02T00:00:00.000Z",
        updated_at: "2026-01-02T00:00:00.000Z",
      },
    ]),
    "ndf_settings.list": listOf(rows),
    "ndf_setting_changes.get": changesOf(),
    "ndf_setting_changes.create": { ok: true, item: { change_id: CHANGE, state: "pending" } },
    "ndf_setting_pulls.create": { ok: true, item: { change_id: CHANGE, state: "pending" } },
    "ndf_setting_changes.withdraw": { ok: true, item: { change_id: CHANGE, state: "withdrawn" } },
  };
  return world;
}

export async function serveNdfSettings(page: Page, rows?: Row[]): Promise<LocalWorld> {
  const world = ndfSettingsWorld(rows);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  return world;
}
