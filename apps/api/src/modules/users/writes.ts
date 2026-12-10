import type { StoredIdentity } from "@nd-factory/contracts/row-codec";
import { rowReplaceOf } from "@nd-factory/contracts/row-codec";
import {
  cognitoSubjectCodec,
  loginCodec,
  loginSubjectCodec,
  userCodec,
  type CognitoSubjectRow,
  type LoginDeleteRow,
  type LoginRow,
  type LoginSubjectRow,
  type UserRow,
} from "@nd-factory/contracts/rows/users";
import type { CognitoLogin } from "@nd-factory/core/auth";
import { cond, deleteIfVersion, putIfAbsent, replaceIfVersion, rowToCreate, type Condition, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Row } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";

// 利用者の書き込みの組み立て（詳細設計「利用者のモジュール」）。書き込みは返すだけで、確定は dispatch が行う。
// この単位は初回（buildFirstSignin）と付け替え（buildRelink）。ほかの組み立ては、それを使うハンドラーの単位が足す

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

// token の auth_time（エポックの秒）を、行に書く UTC の ISO 8601 にする
const authTimeIso = (authTime: number): string => new Date(authTime * 1000).toISOString();

// 初回の 4 行。どれも行が無いときだけ書き、外れたら 409 state_mismatch（同じ IdP のアカウントの別のサインインに負けた）
export function buildFirstSignin(login: CognitoLogin, userId: Id<"usr">, nowIso: string): TransactItem[] {
  const boundAuthTime = authTimeIso(login.authTime);
  const create = (item: Row): TransactItem => putIfAbsent({ table: "users", item, onConflict: "state_mismatch" });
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
        version: 1,
      }),
    ),
    create(rowToCreate(loginSubjectCodec, { user_id: userId, idp: login.idp, subject: login.subject, cognito_sub: login.cognitoSub, bound_auth_time: boundAuthTime, version: 1 })),
    create(bindingOf(login, userId)),
  ];
}

const bindingOf = (login: CognitoLogin, userId: string): Row =>
  rowToCreate(cognitoSubjectCodec, {
    cognito_sub: login.cognitoSub,
    cognito_username: login.username,
    idp: login.idp,
    subject: login.subject,
    user_id: userId,
    bound_auth_time: authTimeIso(login.authTime),
    version: 1,
  });

// 保存してあった version を、書く前の条件にする（列が無い行は無いことを条件にする）
function sameVersion(stored: StoredIdentity): Condition {
  const version = stored.version.kind === "absent" ? cond.notExists("version") : cond.eq("version", stored.version.value);
  const incarnation = stored.incarnation.kind === "absent" ? cond.notExists("incarnation") : cond.eq("incarnation", stored.incarnation.value);
  return cond.and(cond.exists("pk"), version, incarnation);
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
      item: rowReplaceOf(loginCodec, read.login.raw, { ...read.login.row, cognito_sub: login.cognitoSub, bound_auth_time: boundAuthTime }) as Row,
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
  writes.push({
    table: "users",
    op: "check",
    key: { pk: `USER#${userId}`, sk: "LOGIN_DELETE" },
    condition: read.reservation === null ? cond.notExists("pk") : sameVersion(read.reservation.stored),
    onConflict: "state_mismatch",
  });
  return writes;
}
