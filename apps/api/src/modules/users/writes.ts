import type { StoredIdentity } from "@nd-factory/contracts/row-codec";
import { IDEMPOTENCY_TTL_SECONDS } from "@nd-factory/contracts/operation";
import { rowReplaceOf } from "@nd-factory/contracts/row-codec";
import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import {
  cognitoSubjectCodec,
  loginCodec,
  loginDeleteCodec,
  loginLinkCodec,
  loginSubjectCodec,
  userCodec,
  type CognitoSubjectRow,
  type LoginDeleteRow,
  type LoginLinkRow,
  type LoginRow,
  type LoginSubjectRow,
  type UserRow,
} from "@nd-factory/contracts/rows/users";
import type { CognitoLogin } from "@nd-factory/core/auth";
import { checkIfVersion, cond, deleteIfVersion, putIfAbsent, replaceIfVersion, replaceRead, rowToCreate, type Condition, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Row } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { LOGIN_DELETE_LEASE_MS } from "@nd-factory/core/idempotency";

// 利用者の書き込みの組み立て（詳細設計「利用者のモジュール」）。書き込みは返すだけで、確定は dispatch が行う。
// 初回（buildFirstSignin）・付け替え（buildRelink）・つなぐ（buildLink）・連携の解除の予約（buildReservation）と確定（buildUnlink）

// ハンドラーが強い整合で読んだ行。row は読み手の見る形、raw は保存してあった行、stored は保存してあった version と incarnation
export type Loaded<L> = { readonly row: L; readonly raw: Readonly<Record<string, unknown>>; readonly stored: StoredIdentity };

// 付け替えの前提として読む行。reservation は利用者の解除の予約の行（無ければ null）
export type RelinkRead = {
  readonly subject: Loaded<LoginSubjectRow>;
  readonly login: Loaded<LoginRow>;
  // 前の対応の行。無ければ null（その場合は消す件を組まない）
  readonly previousBinding: Loaded<CognitoSubjectRow> | null;
  readonly user: Loaded<UserRow>;
  readonly reservation: Loaded<LoginDeleteRow> | null;
};

// 連携の解除の前提として読む行（logins.delete）。login は解除するログインの組、binding はその cognito_sub の対応の行（Cognito を呼ぶ username を持つ。
// 無ければ null）、reservation は利用者の解除の予約の行（無ければ null）
export type UnlinkRead = {
  readonly user: Loaded<UserRow>;
  readonly login: Loaded<LoginRow>;
  readonly binding: Loaded<CognitoSubjectRow> | null;
  readonly reservation: Loaded<LoginDeleteRow> | null;
};

// token の auth_time（エポックの秒）を、行に書く UTC の ISO 8601 にする
const authTimeIso = (authTime: number): string => new Date(authTime * 1000).toISOString();

// 利用者のテーブルへ、行が無いときだけ書く。外れたら 409 state_mismatch
const create = (item: Row): TransactItem => putIfAbsent({ table: "users", item, onConflict: "state_mismatch" });

// 初回の 4 行。どれも行が無いときだけ書き、外れたら 409 state_mismatch（同じ IdP のアカウントの別のサインインに負けた）
export function buildFirstSignin(login: CognitoLogin, userId: Id<"usr">, nowIso: string): TransactItem[] {
  const boundAuthTime = authTimeIso(login.authTime);
  return [
    create(rowToCreate(userCodec, { user_id: userId, login_count: 1, display_name: "", created_at: nowIso, version: 1 })),
    create(
      rowToCreate(loginCodec, {
        user_id: userId,
        idp: login.idp,
        subject: login.subject,
        cognito_sub: login.cognitoSub,
        bound_auth_time: boundAuthTime,
        linked_at: nowIso,
        ...(login.accountLabel === null ? {} : { account_label: login.accountLabel }),
        email_verified: login.emailVerified,
        ...(login.hostedDomain === undefined ? {} : { hosted_domain: login.hostedDomain }),
        version: 1,
      }),
    ),
    create(rowToCreate(loginSubjectCodec, { user_id: userId, idp: login.idp, subject: login.subject, cognito_sub: login.cognitoSub, bound_auth_time: boundAuthTime, version: 1 })),
    create(bindingOf(login, userId)),
  ];
}

// 対応の行を作る値の形。サインインの token（authTime はエポックの秒）か、流れの行の候補（boundAuthTime は UTC の ISO 8601）から作る
type BindingValue = Pick<CognitoLogin, "cognitoSub" | "username" | "idp" | "subject"> & ({ readonly authTime: number } | { readonly boundAuthTime: string });

const bindingOf = (value: BindingValue, userId: string): Row =>
  rowToCreate(cognitoSubjectCodec, {
    cognito_sub: value.cognitoSub,
    cognito_username: value.username,
    idp: value.idp,
    subject: value.subject,
    user_id: userId,
    bound_auth_time: "boundAuthTime" in value ? value.boundAuthTime : authTimeIso(value.authTime),
    version: 1,
  });

// ログインの組の hosted_domain を、利用者プールの今の値にした行。値が無ければ列を外す
function withHostedDomain(row: LoginRow, hostedDomain: string | undefined): LoginRow {
  const { hosted_domain: _previous, ...kept } = row;
  return hostedDomain === undefined ? kept : { ...kept, hosted_domain: hostedDomain };
}

// 既にある利用者がサインインし直したとき、ログインの組の hosted_domain を今の値へ替える。同じなら何も書かない。
// 読んだ後に行が変わっていたら、dispatch がハンドラーを呼び直す
export function buildHostedDomain(login: Loaded<LoginRow>, hostedDomain: string | undefined): TransactItem[] {
  if (login.row.hosted_domain === hostedDomain) return [];
  return [replaceRead({ table: "users", codec: loginCodec, read: login, next: withHostedDomain(login.row, hostedDomain), onConflict: "rebuild" })];
}

// ログインの付け替え（Cognito の利用者が作り直された後に、同じ IdP のアカウントで入り直したとき、新しい sub を既存の利用者へ結び直す）。
// 4 つを 1 つのトランザクションで行う（login_count は変えない）。
// (1) 前の対応の行を消す（無ければ組まない）。(2) 新しい対応の行を無いときだけ書く。
// (3) ログインの組と一意の行の cognito_sub・bound_auth_time を、読んだ version と「cognito_sub が前の値、user_id が一意の行の利用者」を条件に書き換える。
// (4) 一意の行の利用者の解除の予約の行を、読んだ時に無ければ「無いこと」、別のログインのものなら「読んだ version のまま」であることを照合する。
// 予約がこのログインのものなら、呼び手が書き込みを組まずに 409 state_mismatch を返す（確定仕様の L3）
export function buildRelink(login: CognitoLogin, read: RelinkRead, _nowIso: string): TransactItem[] {
  const subjectRow = read.subject.row;
  const userId = subjectRow.user_id;
  const boundAuthTime = authTimeIso(login.authTime);
  const unchangedBinding = cond.and(cond.eq("cognito_sub", subjectRow.cognito_sub), cond.eq("user_id", userId));

  const writes: TransactItem[] = [];
  if (read.previousBinding !== null) {
    writes.push(
      deleteIfVersion({
        table: "users",
        key: { pk: `COGNITO#${read.previousBinding.row.cognito_sub}`, sk: "COGNITO" },
        expect: { version: read.previousBinding.stored.version, incarnation: read.previousBinding.stored.incarnation },
        onConflict: "state_mismatch",
      }),
    );
  }
  writes.push(putIfAbsent({ table: "users", item: bindingOf(login, userId), onConflict: "state_mismatch" }));
  writes.push(
    replaceIfVersion({
      table: "users",
      item: rowReplaceOf(loginCodec, read.login.raw, { ...withHostedDomain(read.login.row, login.hostedDomain), cognito_sub: login.cognitoSub, bound_auth_time: boundAuthTime }) as Row,
      version: read.login.row.version,
      incarnation: read.login.row.incarnation,
      expect: { version: read.login.stored.version, incarnation: read.login.stored.incarnation },
      extra: unchangedBinding,
      onConflict: "state_mismatch",
    }),
    replaceIfVersion({
      table: "users",
      item: rowReplaceOf(loginSubjectCodec, read.subject.raw, { ...subjectRow, cognito_sub: login.cognitoSub, bound_auth_time: boundAuthTime }) as Row,
      version: subjectRow.version,
      incarnation: subjectRow.incarnation,
      expect: { version: read.subject.stored.version, incarnation: read.subject.stored.incarnation },
      extra: unchangedBinding,
      onConflict: "state_mismatch",
    }),
  );
  const reservationRowKey = reservationKey(userId);
  writes.push(
    read.reservation === null
      ? { table: "users", op: "check", key: reservationRowKey, condition: cond.notExists("pk"), onConflict: "state_mismatch" }
      : checkIfVersion({
          table: "users",
          key: reservationRowKey,
          expect: { version: read.reservation.stored.version, incarnation: read.reservation.stored.incarnation },
          onConflict: "state_mismatch",
        }),
  );
  return writes;
}

// 確定のアイテムの値。idempotencyKey は確定のアイテムの冪等キー（流れの行に残し、送り直しへ同じ成功を返す）、
// emailVerified と hostedDomain は確定の直前に利用者プールから読んだ、検証済みの印と Google の hd
export type ConfirmedLink = { readonly idempotencyKey: string; readonly emailVerified: boolean; readonly hostedDomain?: string };

// ログインをつなぐ確定の書き込み。この順の 5 件を 1 つのトランザクションで確定する（データの文書の logins.create の行）。
// [0] 流れの行を、読んだ version と「state が verified・期限の前」を条件に used へ書き換える（candidate_*（candidate_owner_id を含む）と code_verifier は消し、表示の名前と交換の冪等キーは残す）。
// [1] ログインの組・[2] IdP の主体の一意の行・[3] つなぐ主体の対応の行を、行が無いときだけ書く。
// [4] 利用者の行を、読んだ version を条件に login_count を 1 足した行全体で置き換える（外れたら dispatch がハンドラーを呼び直し、読み直した行へ足す）。
export function buildLink(link: Loaded<LoginLinkRow>, user: Loaded<UserRow>, nowIso: string, confirmed: ConfirmedLink): TransactItem[] {
  const row = link.row;
  const { candidate_sub, candidate_username, candidate_idp, candidate_subject, candidate_auth_time, account_label } = row;
  if (candidate_sub === undefined || candidate_username === undefined || candidate_idp === undefined || candidate_subject === undefined || candidate_auth_time === undefined) {
    throw new Error("確定する流れの行に、つなぐ主体が無い");
  }
  const { candidate_sub: _s, candidate_username: _u, candidate_idp: _i, candidate_subject: _j, candidate_auth_time: _a, candidate_owner_id: _o, code_verifier: _v, ...kept } = row;
  const used: LoginLinkRow = {
    ...kept,
    state: "used",
    used_idempotency_key: confirmed.idempotencyKey,
    linked_idp: candidate_idp,
    linked_subject: candidate_subject,
    expire_at: expireAtSeconds(Date.parse(nowIso) + IDEMPOTENCY_TTL_SECONDS * 1000),
  };
  const userId = row.user_id;
  const create = (item: Row): TransactItem => putIfAbsent({ table: "users", item, onConflict: "state_mismatch" });
  return [
    replaceRead({
      table: "users",
      codec: loginLinkCodec,
      read: link,
      next: used,
      extra: cond.and(cond.eq("state", "verified"), cond.gt("expires_at", nowIso)),
      onConflict: "state_mismatch",
    }),
    create(
      rowToCreate(loginCodec, {
        user_id: userId,
        idp: candidate_idp,
        subject: candidate_subject,
        cognito_sub: candidate_sub,
        bound_auth_time: candidate_auth_time,
        linked_at: nowIso,
        ...(account_label === undefined ? {} : { account_label }),
        email_verified: confirmed.emailVerified,
        ...(confirmed.hostedDomain === undefined ? {} : { hosted_domain: confirmed.hostedDomain }),
        version: 1,
      }),
    ),
    create(rowToCreate(loginSubjectCodec, { user_id: userId, idp: candidate_idp, subject: candidate_subject, cognito_sub: candidate_sub, bound_auth_time: candidate_auth_time, version: 1 })),
    create(bindingOf({ cognitoSub: candidate_sub, username: candidate_username, idp: candidate_idp, subject: candidate_subject, boundAuthTime: candidate_auth_time }, userId)),
    replaceRead({ table: "users", codec: userCodec, read: user, next: { ...user.row, login_count: user.row.login_count + 1 }, onConflict: "rebuild" }),
  ];
}

// 予約の行の書き方（確定仕様の「解除の予約とリースの長さ」）。take は新しく取る、takeover は期限を過ぎた別の実行のリースを引き継ぐ、
// extend は同じ実行の組み直しでリースを延ばす
export type LeaseKind = "take" | "takeover" | "extend";

const reservationKey = (userId: string) => ({ pk: `USER#${userId}`, sk: "LOGIN_DELETE" });

// 予約がこのログインのもの（idp・subject・予約を取った時の cognito_sub が同じ）であること
const sameTarget = (login: LoginRow): Condition => cond.and(cond.eq("idp", login.idp), cond.eq("subject", login.subject), cond.eq("cognito_sub", login.cognito_sub));

// 対応の行が読んだ利用者と bound_auth_time を指すこと
function bindingOfRead(read: UnlinkRead): Loaded<CognitoSubjectRow> {
  if (read.binding === null) throw new Error("対応の行が無いログインの連携の解除は組まない（planUnlink が state_mismatch で返す）");
  return read.binding;
}

// 連携の解除の予約を取る 4 件を、この順に組む（ctx.checkRequester へ渡す。外れた件の番号でハンドラーが理由を決める）。
// [0] 予約の行。take は行が無いときだけ書く。takeover は lease_until が今より前で、予約がこのログインのものなら attempt_id・lease_key・lease_until を自分の値へ書き換える
//     （冪等キーが同じかは問わない。reserved_at は残す）。extend は attempt_id が自分の実行で、予約がこのログインのものなら lease_until だけを延ばす。
//     リースの期限は nowMs に LOGIN_DELETE_LEASE_MS を足した時刻
// [1] 利用者の行の login_count が 2 以上であることの照合（最後のログインを残す。L2）
// [2] ログインの組の行の cognito_sub・bound_auth_time が読んだ値であることの照合
// [3] 対応の行の user_id・bound_auth_time が読んだ値であることの照合
export function buildReservation(kind: LeaseKind, read: UnlinkRead, run: { readonly attemptId: string; readonly leaseKey: string; readonly nowMs: number }): TransactItem[] {
  const user = read.user.row;
  const login = read.login.row;
  const binding = bindingOfRead(read);
  const nowIso = new Date(run.nowMs).toISOString();
  const leaseUntil = new Date(run.nowMs + LOGIN_DELETE_LEASE_MS).toISOString();
  return [
    reservationWrite(kind, read, run, nowIso, leaseUntil),
    { table: "users", op: "check", key: { pk: `USER#${user.user_id}`, sk: "USER" }, condition: cond.and(cond.exists("pk"), cond.ge("login_count", 2)), onConflict: "state_mismatch" },
    {
      table: "users",
      op: "check",
      key: { pk: `USER#${login.user_id}`, sk: `LOGIN#${login.idp}#${login.subject}` },
      condition: cond.and(cond.exists("pk"), cond.eq("cognito_sub", login.cognito_sub), cond.eq("bound_auth_time", login.bound_auth_time)),
      onConflict: "version_mismatch",
    },
    {
      table: "users",
      op: "check",
      key: { pk: `COGNITO#${binding.row.cognito_sub}`, sk: "COGNITO" },
      condition: cond.and(cond.exists("pk"), cond.eq("user_id", binding.row.user_id), cond.eq("bound_auth_time", binding.row.bound_auth_time)),
      onConflict: "state_mismatch",
    },
  ];
}

function reservationWrite(kind: LeaseKind, read: UnlinkRead, run: { readonly attemptId: string; readonly leaseKey: string }, nowIso: string, leaseUntil: string): TransactItem {
  const login = read.login.row;
  if (kind === "take") {
    return putIfAbsent({
      table: "users",
      item: rowToCreate(loginDeleteCodec, {
        user_id: login.user_id,
        idp: login.idp,
        subject: login.subject,
        cognito_sub: login.cognito_sub,
        reserved_at: nowIso,
        attempt_id: run.attemptId,
        lease_key: run.leaseKey,
        lease_until: leaseUntil,
        version: 1,
      }),
      onConflict: "state_mismatch",
    });
  }
  const reservation = read.reservation;
  if (reservation === null) throw new Error(`予約の行が無いと ${kind} は組まない（planUnlink が take を返す）`);
  const next: LoginDeleteRow =
    kind === "takeover" ? { ...reservation.row, attempt_id: run.attemptId, lease_key: run.leaseKey, lease_until: leaseUntil } : { ...reservation.row, lease_until: leaseUntil };
  const lease = kind === "takeover" ? cond.lt("lease_until", nowIso) : cond.eq("attempt_id", run.attemptId);
  return replaceIfVersion({
    table: "users",
    item: rowReplaceOf(loginDeleteCodec, reservation.raw, next) as Row,
    version: reservation.row.version,
    incarnation: reservation.row.incarnation,
    expect: { version: reservation.stored.version, incarnation: reservation.stored.incarnation },
    extra: cond.and(lease, sameTarget(login)),
    onConflict: "state_mismatch",
  });
}

// 連携の解除を確定する 5 件（Cognito の利用者を消した後に返す）。
// ログインの組の行（bound_auth_time が読んだ値＝アイテムの値であることも条件）と一意の行は読んだ値を条件に消し、外れたら version_mismatch。
// 対応の行は読んだ version を条件に消し、予約の行は attempt_id が自分の実行で、このログインのものであることを条件に消し、外れたら state_mismatch。
// 利用者の行は login_count を 1 引いた行全体を、読んだ version を条件に置き換える（外れたら rebuild。dispatch が呼び直して読み直した行で組む）
export function buildUnlink(read: UnlinkRead, attemptId: string): TransactItem[] {
  const user = read.user;
  const login = read.login.row;
  const binding = bindingOfRead(read);
  return [
    deleteIfVersion({
      table: "users",
      key: { pk: `USER#${login.user_id}`, sk: `LOGIN#${login.idp}#${login.subject}` },
      expect: { version: read.login.stored.version, incarnation: read.login.stored.incarnation },
      extra: cond.and(cond.eq("cognito_sub", login.cognito_sub), cond.eq("bound_auth_time", login.bound_auth_time)),
      onConflict: "version_mismatch",
    }),
    {
      table: "users",
      op: "delete",
      key: { pk: `LOGIN#${login.idp}#${login.subject}`, sk: "LOGIN" },
      condition: cond.and(cond.exists("pk"), cond.eq("user_id", login.user_id), cond.eq("cognito_sub", login.cognito_sub), cond.eq("bound_auth_time", login.bound_auth_time)),
      onConflict: "version_mismatch",
    },
    deleteIfVersion({
      table: "users",
      key: { pk: `COGNITO#${binding.row.cognito_sub}`, sk: "COGNITO" },
      expect: { version: binding.stored.version, incarnation: binding.stored.incarnation },
      extra: cond.eq("user_id", login.user_id),
      onConflict: "state_mismatch",
    }),
    {
      table: "users",
      op: "delete",
      key: reservationKey(login.user_id),
      condition: cond.and(cond.exists("pk"), cond.eq("attempt_id", attemptId), sameTarget(login)),
      onConflict: "state_mismatch",
    },
    replaceIfVersion({
      table: "users",
      item: rowReplaceOf(userCodec, user.raw, { ...user.row, login_count: user.row.login_count - 1 }) as Row,
      version: user.row.version,
      incarnation: user.row.incarnation,
      expect: { version: user.stored.version, incarnation: user.stored.incarnation },
      onConflict: "rebuild",
    }),
  ];
}
