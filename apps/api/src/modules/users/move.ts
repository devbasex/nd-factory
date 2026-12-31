import { cognitoSubjectCodec, loginCodec, loginSubjectCodec, userCodec, type CognitoSubjectRow, type LoginLinkRow, type LoginRow, type LoginSubjectRow, type UserRow } from "@nd-factory/contracts/rows/users";
import { cond, deleteIfVersion, replaceRead, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db, StoredRow, TableName } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { candidateTeamsOf } from "../teams/seats-of.ts";
import { load } from "./load.ts";
import { buildLink, type Loaded } from "./writes.ts";

// ログインの移し（#720。docs/nd-factory/detail/signin.md の「ログインを移す」）。つなぐアカウントが別の利用者に結ばれていて、その利用者が空なら、
// ログインを今の利用者へ移し、空の利用者を消す。空でなければ移さず、残っているものを返す

// 移しを止める、元の利用者に残っているもの（contracts の logins.create の move.remaining）
export type MoveBlocker = "teams" | "machines" | "logins" | "delegations" | "notices" | "other";

// 表ごとに、元の利用者の区切り（USER#<利用者>）の行の並びの鍵を、移しを止めるもの（null は止めない）へ分ける
type Classify = (sk: string) => MoveBlocker | null;

// db-users: 利用者の行とログインの組は下で照らす。つなぐ流れの行と多要素認証の問いは期限で消えるので止めない。
// 多要素認証のまとめの行（MFA）は、手段をすべて消した後も残るので止めない。手段が残れば、手段の行（MFA#）が止める
const usersRow =
  (movingLoginSk: string): Classify =>
  (sk) => {
    if (sk === "USER" || sk === movingLoginSk || sk.startsWith("LINK#") || sk === "MFA" || sk.startsWith("MFA_CHALLENGE#")) return null;
    if (sk.startsWith("LOGIN#") || sk === "LOGIN_DELETE") return "logins";
    if (sk.startsWith("DELEGATION#") || sk.startsWith("DELEGATION_USED#")) return "delegations";
    return "other";
  };

// db-local: マシン（分けた照合の行・様子の行・保存した量の行を含む）・登録の途中・接続・削除待ちは PC。マシンの数・短いセッション ID の採番・最終閲覧時刻は中身を持たず、ミッションの証明は期限で消えるので止めない
const localRow: Classify = (sk) => {
  if (sk === "MACHINE_COUNT" || sk === "SESSION_NUMBER" || sk === "LOCAL_READ" || sk.startsWith("MISSION#")) return null;
  if (/^MACHINE(_AUTH|_PULSE|_BYTES)?#/.test(sk) || sk.startsWith("REGISTRATION#") || sk.startsWith("CONNECTION#") || sk === "PURGE_USER") return "machines";
  return "other";
};

// db-notices: 通知と通知先はどちらも利用者が残したもの
const noticesRow: Classify = () => "notices";

// 区切りの行を、頁を最後まで強い整合で読む（退会の delete.ts も使う）
export async function partitionRows(db: Db, table: TableName, pk: string): Promise<StoredRow[]> {
  const rows: StoredRow[] = [];
  let startKey: StoredRow | null = null;
  do {
    const page = await db.query(table, { partition: { column: "pk", value: pk } }, { consistent: true, startKey });
    rows.push(...page.items);
    startKey = page.lastKey;
  } while (startKey !== null);
  return rows;
}

/**
 * 元の利用者に残っているもの（重なりを除き、MoveBlocker の並びの順）。空なら移せる。
 * 席は索引（結果整合）の候補で見る。招待と承認はチームの席が無いと作れないので、席で見る
 */
export async function remainingOf(db: Db, ownerId: Id<"usr">, moving: Pick<LoginRow, "idp" | "subject">): Promise<MoveBlocker[]> {
  const pk = `USER#${ownerId}`;
  const [users, local, notices, seats, user] = await Promise.all([
    partitionRows(db, "users", pk),
    partitionRows(db, "local", pk),
    partitionRows(db, "notices", pk),
    candidateTeamsOf(db, ownerId),
    load(db, userCodec, { pk, sk: "USER" }),
  ]);
  const found = new Set<MoveBlocker>();
  const add = (rows: readonly StoredRow[], classify: Classify) => {
    for (const row of rows) {
      const blocker = classify(String(row["sk"]));
      if (blocker !== null) found.add(blocker);
    }
  };
  add(users, usersRow(`LOGIN#${moving.idp}#${moving.subject}`));
  add(local, localRow);
  add(notices, noticesRow);
  if (seats.length > 0) found.add("teams");
  if (user !== null && user.row.login_count > 1) found.add("logins");
  const order: readonly MoveBlocker[] = ["teams", "machines", "logins", "delegations", "notices", "other"];
  return order.filter((b) => found.has(b));
}

// 移しの前提として読む元の利用者の行。どれかが無いか、つなぐ主体を指していなければ null
export type MoveRead = {
  readonly ownerUser: Loaded<UserRow>;
  readonly ownerLogin: Loaded<LoginRow>;
  readonly subject: Loaded<LoginSubjectRow>;
  readonly binding: Loaded<CognitoSubjectRow>;
};

export async function readMove(db: Db, link: LoginLinkRow): Promise<MoveRead | null> {
  const { candidate_owner_id: ownerId, candidate_idp: idp, candidate_subject: subject, candidate_sub: sub } = link;
  if (ownerId === undefined || idp === undefined || subject === undefined || sub === undefined) return null;
  const [ownerUser, ownerLogin, subjectRow, binding] = await Promise.all([
    load(db, userCodec, { pk: `USER#${ownerId}`, sk: "USER" }),
    load(db, loginCodec, { pk: `USER#${ownerId}`, sk: `LOGIN#${idp}#${subject}` }),
    load(db, loginSubjectCodec, { pk: `LOGIN#${idp}#${subject}`, sk: "LOGIN" }),
    load(db, cognitoSubjectCodec, { pk: `COGNITO#${sub}`, sk: "COGNITO" }),
  ]);
  if (ownerUser === null || ownerLogin === null || subjectRow === null || binding === null) return null;
  const pointsToOwner = subjectRow.row.user_id === ownerId && subjectRow.row.cognito_sub === sub && binding.row.user_id === ownerId && ownerLogin.row.cognito_sub === sub;
  return pointsToOwner ? { ownerUser, ownerLogin, subject: subjectRow, binding } : null;
}

/**
 * ログインを移す確定の書き込み。この順の 8 件を 1 つのトランザクションで確定する。
 * [0] 流れの行を used へ・[1] 今の利用者のログインの組を無いときだけ書く・[4] 今の利用者の login_count を 1 足す（ここまで buildLink と同じ）。
 * [2] 一意の行と [3] 対応の行は、読んだ version と「元の利用者を指す」ことを条件に、今の利用者へ書き換える。bound_auth_time はつなぐときの認証の時刻にし、
 *     元の利用者で始めたセッションの token を通さない。
 * [5] 元の利用者のログインの組と [6] 利用者の行を、読んだ version を条件に消す。[7] 元の利用者に解除の予約が無いことを照らす
 */
export function buildMove(link: Loaded<LoginLinkRow>, user: Loaded<UserRow>, read: MoveRead, nowIso: string, confirmed: { readonly idempotencyKey: string; readonly emailVerified: boolean }): TransactItem[] {
  const [used, pair, , , count] = buildLink(link, user, nowIso, confirmed);
  const { candidate_auth_time: boundAuthTime, candidate_username: username } = link.row;
  if (used === undefined || pair === undefined || count === undefined || boundAuthTime === undefined || username === undefined) throw new Error("移す流れの行に、つなぐ主体が無い");
  const userId = user.row.user_id;
  const ownerId = read.ownerUser.row.user_id;
  const ownedBy = cond.eq("user_id", ownerId);
  return [
    used,
    pair,
    replaceRead({ table: "users", codec: loginSubjectCodec, read: read.subject, next: { ...read.subject.row, user_id: userId, bound_auth_time: boundAuthTime }, extra: ownedBy, onConflict: "state_mismatch" }),
    replaceRead({
      table: "users",
      codec: cognitoSubjectCodec,
      read: read.binding,
      next: { ...read.binding.row, user_id: userId, cognito_username: username, bound_auth_time: boundAuthTime },
      extra: ownedBy,
      onConflict: "state_mismatch",
    }),
    count,
    deleteIfVersion({
      table: "users",
      key: { pk: `USER#${ownerId}`, sk: `LOGIN#${read.ownerLogin.row.idp}#${read.ownerLogin.row.subject}` },
      expect: { version: read.ownerLogin.stored.version, incarnation: read.ownerLogin.stored.incarnation },
      onConflict: "state_mismatch",
    }),
    deleteIfVersion({ table: "users", key: { pk: `USER#${ownerId}`, sk: "USER" }, expect: { version: read.ownerUser.stored.version, incarnation: read.ownerUser.stored.incarnation }, onConflict: "state_mismatch" }),
    { table: "users", op: "check", key: { pk: `USER#${ownerId}`, sk: "LOGIN_DELETE" }, condition: cond.notExists("pk"), onConflict: "state_mismatch" },
  ];
}
