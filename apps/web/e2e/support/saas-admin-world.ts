import type { OneItem } from "../../src/app/operations.ts";
import { listOf, type LocalWorld } from "./local-server.ts";
import { CREATED_AT, SELF, USER_ID } from "./network.ts";

// 設定の「SaaS 管理」（R26。docs/nd-factory/feature-toggles.md の「SaaS 管理ページ」）の作り物の世界。saas-admin.spec.ts と、フロントの全体を描く単体テスト
// （apps/web/test/saas-admin-app.test.tsx）が使う。フラグ・SaaS オーナー・操作の記録を持ち、書いた結果を次の読み出しへ返す
export const ALICE = "usr_01935b4e-7c2a-7d10-8f3e-00000000b0a1";
export const BOB = "usr_01935b4e-7c2a-7d10-8f3e-00000000b0b0";
const PEOPLE: Record<string, string> = { [USER_ID]: "acme", [ALICE]: "Alice", [BOB]: "Bob" };
// 確認済みのメールアドレス。作り物の API は、ここに無いアドレスには当てない
const EMAILS: Record<string, string> = { "alice@example.com": ALICE };

type UserValue = { user_id: string; display_name: string; on: boolean; version: number };
type Flag = { name: string; kind: "ops" | "release" | "ndf"; remove_by: string | null; global: { on: boolean; version: number } | null; users: UserValue[]; ndf?: { description: string; description_en: string | null; editable: boolean; readings: unknown[] } };
type Usage = OneItem<"saas_feature_usage.get">;
type DeveloperMode = { project_id: string; name: string; on: boolean };
export type Server = { flags: Flag[]; owners: string[]; modes: DeveloperMode[]; localBrowser: boolean; records: unknown[]; usage: Usage };
type Item = Record<string, unknown>;

const NOT_FOUND = { ok: false, status: 404, reason: "not_found" };

export function serverOf(owners: string[]): Server {
  return {
    flags: [
      { name: "notice.web_push", kind: "ops", remove_by: null, global: null, users: [] },
      { name: "notice.slack", kind: "ops", remove_by: null, global: { on: true, version: 1 }, users: [] },
    ],
    owners,
    // 本人が見られるプロジェクトと、本人が開発者モードを入れているか
    modes: [
      { project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000c101", name: "acme-web", on: false },
      { project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000c102", name: "acme-api", on: true },
    ],
    localBrowser: true,
    records: [{ record_id: "aud_01935b4e-7c2a-7d10-8f3e-00000000c001", occurred_at: CREATED_AT, actor: { kind: "migration" }, operation: "", changes: [{ kind: "owner", user_id: USER_ID, display_name: "acme", action: "add" }], developer_mode: null }],
    usage: { counted_days: [], judged_days: 14, low_below: 10, features: [] },
  };
}

// 作り物の API。書く操作は状態を変え、操作の記録に 1 件足す
export function saasReplies(server: Server, environment: "development" | "production" | null, locale: "ja" | "en"): LocalWorld["replies"] {
  const record = (operation: string, change: Item) =>
    server.records.unshift({ record_id: `aud_01935b4e-7c2a-7d10-8f3e-${(0xc100 + server.records.length).toString(16).padStart(12, "0")}`, occurred_at: CREATED_AT, actor: { kind: "human", user_id: USER_ID, display_name: "acme" }, operation, changes: [change], developer_mode: null });
  const owner = server.owners.includes(USER_ID);
  return {
    "teams.list": listOf([{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme", my_role: "owner" }]),
    "users.get": { ok: true, item: { ...SELF, locale, ...(owner ? { saas_admin: { environment_kind: environment } } : {}) } },
    "saas_users.get": (item: Item) => {
      const id = typeof item["user_id"] === "string" ? item["user_id"] : EMAILS[String(item["email"])];
      return id !== undefined && id in PEOPLE ? { ok: true, item: { user_id: id, display_name: PEOPLE[id] } } : NOT_FOUND;
    },
    "saas_flags.list": () => listOf(server.flags),
    "saas_flags.update": (item: Item) => {
      const flag = server.flags.find((f) => f.name === item["name"])!;
      const on = item["value"] === "unset" ? null : item["value"] === "on";
      if (item["level"] === "global") {
        record("saas_flags.update", { kind: "flag", name: flag.name, level: "global", before: flag.global?.on ?? null, after: on });
        flag.global = on === null ? null : { on, version: (flag.global?.version ?? 0) + 1 };
        return { ok: true, item: { name: flag.name, level: "global", on, version: flag.global?.version ?? null } };
      }
      const userId = String(item["user_id"]);
      const before = flag.users.find((u) => u.user_id === userId);
      flag.users = flag.users.filter((u) => u.user_id !== userId);
      if (on !== null) flag.users.push({ user_id: userId, display_name: PEOPLE[userId]!, on, version: (before?.version ?? 0) + 1 });
      record("saas_flags.update", { kind: "flag", name: flag.name, level: "user", user_id: userId, display_name: PEOPLE[userId], before: before?.on ?? null, after: on });
      return { ok: true, item: { name: flag.name, level: "user", user_id: userId, on, version: on === null ? null : (before?.version ?? 0) + 1 } };
    },
    "saas_owners.list": () => listOf(server.owners.map((id) => ({ user_id: id, display_name: PEOPLE[id], added_at: CREATED_AT }))),
    "saas_owners.add": (item: Item) => {
      const id = String(item["user_id"]);
      if (server.owners.includes(id)) return { ok: false, status: 409, reason: "already_saas_owner" };
      server.owners.push(id);
      record("saas_owners.add", { kind: "owner", user_id: id, display_name: PEOPLE[id], action: "add" });
      return { ok: true, item: { user_id: id } };
    },
    "saas_owners.remove": (item: Item) => {
      const id = String(item["user_id"]);
      if (server.owners.length === 1) return { ok: false, status: 409, reason: "last_saas_owner" };
      server.owners = server.owners.filter((o) => o !== id);
      record("saas_owners.remove", { kind: "owner", user_id: id, display_name: PEOPLE[id], action: "remove" });
      return { ok: true, item: { user_id: id } };
    },
    "feature_flags.get": { ok: true, item: { flags: [{ name: "local_browser", on: server.localBrowser }] } },
    "saas_developer_modes.list": () => listOf(server.modes),
    "saas_developer_modes.update": (item: Item) => {
      const mode = server.modes.find((m) => m.project_id === item["project_id"]);
      if (mode === undefined) return NOT_FOUND;
      const on = item["on"] === true;
      record("saas_developer_modes.update", { kind: "developer_mode", user_id: USER_ID, display_name: "acme", project: { project_id: mode.project_id, name: mode.name }, before: mode.on, after: on });
      server.modes = server.modes.map((m) => (m === mode ? { ...m, on } : m));
      return { ok: true, item: { project_id: mode.project_id, on } };
    },
    "saas_audit_records.list": () => listOf(server.records),
    "saas_feature_usage.get": () => ({ ok: true, item: server.usage }),
  };
}

