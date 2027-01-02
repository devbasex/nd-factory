import { type ApiReply } from "../../offline/api-transport.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { readAllPages, type RouteClient } from "../../app/operations.ts";
import { projectSettingsPath, routePath } from "../../routes/route-table.ts";

// 照合できない間（端末のデータを使えないか、ほかのタブの照合できない送信が残る間）に、冪等キーつきの操作を押したときの扱い
// （web-data.md の「操作の 3 つの扱い」の「照合できない間の押下」）。人に聞く前にフロントが確かめる。
//   repeatable: 2 回送っても結果が増えない。聞かずに送る
//   list: 作る操作。送る前に一覧を読み直し、同じ名前や宛先のものが無ければ聞かずに送る。あれば、それを見せて聞く
//   ask: 確かめる方法が無い。何が 2 回起きるかを、その操作の言葉で書いて聞く。端末のデータを開いている途中は聞かずに送る

type Row = Record<string, unknown>;

/** 一覧を読み直して見つけた、同じ名前や宛先のもの。open はそれを開くページの path で、開くページが無ければ null */
export type Found = { name: string; createdAt: string | null; open: string | null };

/** 読み直しに使う口。frame は枠の一覧（teams.list・projects.list）を読むクライアントで、無ければ読めない */
type PressReads = {
  frame: RouteClient<"frame"> | null;
  call: (name: string, items: readonly unknown[]) => Promise<ApiReply>;
};

/** 作るものの呼び分け。聞く文言のキー（write.check.list.<words>）を選ぶ */
export type ListWords = "team" | "project" | "invitation";

export type PressCheck =
  | { kind: "repeatable" }
  // find は一覧を読み直して同じものを探す。無ければ null、読めなければ "unreadable"
  | { kind: "list"; words: ListWords; find: (reads: PressReads, sent: Row) => Promise<Found | null | "unreadable"> }
  | { kind: "ask"; twice: MessageKey };

const REPEATABLE: PressCheck = { kind: "repeatable" };
const ask = (twice: MessageKey): PressCheck => ({ kind: "ask", twice });

const asRow = (value: unknown): Row | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Row) : null);
const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

// 1 件の読み出しの成功のアイテム。読めなければ null
async function readItem(reads: PressReads, name: string, item: Row): Promise<Row | null> {
  const reply = await reads.call(name, [item]).catch(() => null);
  if (reply === null || reply.kind !== "response" || !reply.result.ok) return null;
  const first = asRow(reply.result.results[0]);
  return first?.["ok"] === true ? asRow(first["item"]) : null;
}

// 一覧の 1 ページ目の行。読めなければ null（招待の一覧はチームごとに少ないので、先頭のページだけを見る）
async function readRows(reads: PressReads, name: string, item: Row): Promise<Row[] | null> {
  const reply = await reads.call(name, [item]).catch(() => null);
  if (reply === null || reply.kind !== "response" || !reply.result.ok) return null;
  const first = asRow(reply.result.results[0]);
  if (first?.["ok"] !== true || !Array.isArray(first["items"])) return null;
  return first["items"].map(asRow).filter((row): row is Row => row !== null);
}

const teamPath = (teamId: string) => routePath("R9").replace(":teamId", encodeURIComponent(teamId));

// 同じ名前のチーム。作られた時刻は teams.get で読み、読めなければ時刻を出さない
async function findTeam(reads: PressReads, sent: Row): Promise<Found | null | "unreadable"> {
  if (reads.frame === null) return "unreadable";
  const read = await readAllPages(reads.frame, "teams.list").catch(() => null);
  if (read === null || read.kind !== "ok") return "unreadable";
  const row = read.items.find((team) => team.name === sent["name"]);
  if (row === undefined) return null;
  const detail = await readItem(reads, "teams.get", { team_id: row.team_id }).catch(() => null);
  return { name: row.name, createdAt: text(detail?.["created_at"]), open: teamPath(row.team_id) };
}

// 同じチームの同じ名前のプロジェクト。プロジェクトは作られた時刻を返さない
async function findProject(reads: PressReads, sent: Row): Promise<Found | null | "unreadable"> {
  if (reads.frame === null) return "unreadable";
  const read = await readAllPages(reads.frame, "projects.list").catch(() => null);
  if (read === null || read.kind !== "ok") return "unreadable";
  const row = read.items.find((project) => project.team_id === sent["team_id"] && project.name === sent["name"]);
  if (row === undefined) return null;
  return { name: row.name, createdAt: null, open: projectSettingsPath(row.project_id) };
}

// 同じ宛先への、まだ受けられていない招待
async function findInvitation(reads: PressReads, sent: Row): Promise<Found | null | "unreadable"> {
  const rows = await readRows(reads, "invitations.list", { team_id: sent["team_id"] });
  if (rows === null) return "unreadable";
  const row = rows.find((invitation) => invitation["state"] === "pending" && invitation["email"] === sent["email"]);
  if (row === undefined) return null;
  return { name: String(row["email"]), createdAt: text(row["created_at"]), open: null };
}

/**
 * フロントが送る冪等キーつきの操作の扱い。冪等キーを持たない操作は送り直さず、照合できない間の押下の扱いを持たない。
 * 表に無い操作はテストが落とす（press-check.test.ts）
 * @internal
 */
export const PRESS_CHECKS: Readonly<Record<string, PressCheck>> = {
  // 2 回送っても結果が増えない（同じものを消す・同じ導入を結ぶ・同じ招待を受ける・版を持つ）
  "logins.delete": REPEATABLE,
  "invitations.accept": REPEATABLE,
  "github_installations.start": REPEATABLE,
  "github_installations.verify": REPEATABLE,
  "github_installations.link": REPEATABLE,
  "repositories.add": REPEATABLE,
  // 1 人に 1 つなので、2 回目は断られる
  "work_repositories.create": REPEATABLE,
  // 同じ置き場の同じ名前は 1 つなので、2 回目は断られる
  "secrets.create": REPEATABLE,
  // もう渡してあれば、2 回目は何も書かずに成功する
  "secret_shares.create": REPEATABLE,
  "project_transfers.create": REPEATABLE,
  "approvals.answer": REPEATABLE,
  "machines.delete": REPEATABLE,
  // もう解除していれば、2 回目は断られる
  "machine_detaches.create": REPEATABLE,
  // 版を持ち、利用者の行が消えていれば 2 回目は通らない（退会。#131）
  "users.delete": REPEATABLE,
  // 見ていた値と違えば断るので、2 回目は何も変えない
  "ndf_setting_changes.create": REPEATABLE,
  // 開いている Pull Request の値と同じなら、2 回目は何も足さない
  "ndf_setting_pulls.create": REPEATABLE,
  // 開いている Pull Request の、そのサブリポジトリの値だけを同じ値に替えるので、2 回目は何も足さない
  "sub_patrols.update": REPEATABLE,
  // 同じ指示を PC がまだ受けていなければ、2 回目は残し直さない。受けた後の戻す指示は、印の世代が変わっていて断られる
  "machine_stops.create": REPEATABLE,
  "machine_starts.create": REPEATABLE,
  // まだ候補を返していない依頼があれば、2 回目はそれを返す
  "secret_scans.create": REPEATABLE,
  // まだ渡していない同じ依頼を置き換える。渡した後の 2 回目も、読むだけの確認をもう一度打つだけ
  "secret_checks.create": REPEATABLE,
  "secret_transfers.create": ask("write.check.twice.secret_transfers_create"),
  // もう確定したか戻した変更は、2 回目は断られる
  "setting_plans.apply": REPEATABLE,
  "setting_plans.import": REPEATABLE,
  "setting_changes.revert": REPEATABLE,
  // 2 つ付いても、同じ中身と渡す先の印が 2 つ残るだけである
  "development_confirmations.create": REPEATABLE,
  "machine_registrations.confirm_code": REPEATABLE,
  // 動いている準備があれば、2 回目は断られる
  "cloud_setups.create": REPEATABLE,
  "ndf_auths.delete": REPEATABLE,
  // もう止まっていれば、2 回目は何もしない
  "local_inputs.interrupt": REPEATABLE,
  // 同じ Issue の待っている頼みがあれば、2 回目はそれを返す。計画に入った後の 2 回目は、nd ランタイムが打たずに断る
  "session_queue_issues.add": REPEATABLE,
  // 新しい送り先を求めるだけで、使わなかった送り先は期限で消える
  "local_input_images.create": REPEATABLE,
  // テーマごとに 1 つなので、2 回目は今ある相談を返す
  "consultations.create": REPEATABLE,
  // 渡した結果が届くまで、同じ相談からの次の渡しは断られる（作ったかを確かめられなければ作り直さない）
  "consultations.hand": REPEATABLE,
  "allowed_domains.create": REPEATABLE,
  // 同じ公開鍵の Chrome は 1 つなので、2 回目は今ある登録を返す
  "local_browsers.create": REPEATABLE,
  // 自分が入れたものと同じ名前は 1 つなので、2 回目は断られる
  "plugins.create": REPEATABLE,
  // 1 つのチームに種類ごとに 1 つなので、2 回目は断られる
  "connector_apps.create": REPEATABLE,
  // 許可のページの URL を出し直すだけで、接続は増えない
  "connections.create": REPEATABLE,
  // 戻りは 1 回しか受け取らず、2 回目は断られる
  "connections.complete": REPEATABLE,
  // 同じ種類は 1 つなので、2 回目は断られるか、同じ接続の Cookie を上書きする
  "connections.login": REPEATABLE,
  // もう切断していれば、2 回目は断られる
  "connections.delete": REPEATABLE,
  "organizers.close": REPEATABLE,
  "organizers.resume": REPEATABLE,
  // 既に SaaS オーナーの人を足し直すと 409 already_saas_owner で、印の行は増えない
  "saas_owners.add": REPEATABLE,
  // 多要素認証の問いと答えは 1 回だけ使え、2 回目は断られる。作り直した控えのコードは、後の組だけが使える
  "mfa_challenges.create": REPEATABLE,
  "mfa_methods.create": REPEATABLE,
  "mfa_confirmations.create": REPEATABLE,
  "mfa_recoveries.create": REPEATABLE,
  // 2 つ目の依頼は 1 つ目を置き換え、2 つ目の答えは断られる
  "mfa_phone_requests.create": REPEATABLE,
  "mfa_phone_answers.create": REPEATABLE,
  "mfa_recovery_codes.create": REPEATABLE,

  // 作る操作。一覧を読み直す
  "teams.create": { kind: "list", words: "team", find: findTeam },
  "projects.create": { kind: "list", words: "project", find: findProject },
  "invitations.create": { kind: "list", words: "invitation", find: findInvitation },

  // 確かめる方法が無い
  "sessions.create": ask("write.check.twice.sessions_create"),
  "login_links.create": ask("write.check.twice.login_links_create"),
  "logins.create": ask("write.check.twice.logins_create"),
  "notification_targets.create": ask("write.check.twice.notification_targets_create"),
  "notification_targets.test": ask("write.check.twice.notification_targets_test"),
  "account_groups.create": ask("write.check.twice.account_groups_create"),
  "delegations.create": ask("write.check.twice.delegations_create"),
  "machines.create": ask("write.check.twice.machines_create"),
  "machine_registrations.create": ask("write.check.twice.machine_registrations_create"),
  "local_inputs.create": ask("write.check.twice.local_inputs_create"),
  "session_containers.create": ask("write.check.twice.session_containers_create"),
  "ndf_auth_logins.create": ask("write.check.twice.ndf_auth_logins_create"),
  "organizers.create": ask("write.check.twice.organizers_create"),
  "organizer_messages.create": ask("write.check.twice.organizer_messages_create"),
  "issue_requests.create": ask("write.check.twice.issue_requests_create"),
};

// 表に無い操作（テストの作り物の操作など）は、確かめる方法が無いとして聞く
const UNLISTED = ask("write.check.twice.unknown");

export const pressCheckOf = (operation: string): PressCheck => PRESS_CHECKS[operation] ?? UNLISTED;
