import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { cognitoSubjectCodec, loginCodec, loginDeleteCodec, loginSubjectCodec, sessionRevocationCodec, userCodec } from "@nd-factory/contracts/rows/users";
import { type Principal, SESSION_REVOKED_KEEP_MS } from "@nd-factory/core/auth";
import { putIfAbsent, rowToCreate, cond, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { newId, type Id } from "@nd-factory/core/ids";
import { dropSignInRows } from "../mfa/sign-in-rows.ts";
import type { UserModuleDeps } from "./index.ts";
import { load } from "./load.ts";
import { buildFirstSignin, buildHostedDomain, buildRelink } from "./writes.ts";

// sessions.create・sessions.delete（詳細設計「利用者のモジュール」）。
// どちらも取り消しの行を照合しない（照合は dispatch が足す）。理由のコードはどの 409 も state_mismatch にそろえる（フロントの分岐を 1 つにする）

const rejected = { ok: false, status: 409, reason: "state_mismatch" } as const;

// 初めて見るログインで、まだ「新しく始める」を選んでいない。何も書かず、フロントが案内を出す（#720）
const firstSignin = { ok: false, status: 409, reason: "first_signin" } as const;

const reject = (): HandlerOutput => ({ result: rejected, writes: [] });

const succeeded = (userId: string): HandlerOutput["result"] => ({ ok: true, item: { user_id: userId } });

// 主体が human（利用者の行がある人）なら自分の行を返す。newcomer（利用者プールには居るが、利用者の行がまだ無い人）なら、
// IdP の主体の一意の行を読んで、初回・付け替え・別の要求が先に結んだ場合のどれかにする。初回は start_new が真のときだけ利用者を作る
export const sessionsCreateHandler =
  (deps: UserModuleDeps): Handler =>
  async (item, ctx) => {
    const { principal } = ctx;
    if (principal.kind === "human") return signedIn(deps, ctx, principal);
    if (principal.kind !== "newcomer") throw new Error("人の主体だけが呼べる操作");
    const login = principal.login;
    const subject = await load(ctx.db, loginSubjectCodec, { pk: `LOGIN#${login.idp}#${login.subject}`, sk: "LOGIN" });

    // 初めてのサインイン
    if (subject === null) {
      if ((item as { start_new?: true }).start_new !== true) {
        deps.log?.info("サインインを止めて案内した", { result: "first_signin" });
        return { result: firstSignin, writes: [] };
      }
      const userId = newId("usr", deps.clock);
      const nowIso = deps.clock.iso();
      // 利用者の居ない環境で最初に作られた利用者なら、同じトランザクションで最初の SaaS オーナーにする（移行をまだ流していない環境では付けず、移行に任せる）
      const saas = (await deps.saasOwners?.first(ctx.db, userId, nowIso)) ?? { writes: [], changes: [] };
      deps.log?.info("サインインを処理した", { result: "first" });
      return {
        result: succeeded(userId),
        writes: [...buildFirstSignin(login, userId, nowIso), ...saas.writes],
        createdUserId: userId,
        ...(saas.changes.length === 0 ? {} : { auditSaas: saas.changes }),
      };
    }

    const owner = subject.row.user_id as Id<"usr">;
    // 別の要求が先に結んだ（同じ sub）。結んだ時より前にサインインした古いセッションは何も書かずに断り、そうでなければ対応の行の照合だけを返す
    if (subject.row.cognito_sub === login.cognitoSub) {
      if (login.authTime * 1000 < Date.parse(subject.row.bound_auth_time)) {
        deps.log?.info("サインインを断った", { result: "rejected", reason: "stale_auth_time" });
        return reject();
      }
      const stillBound: TransactItem = {
        table: "users",
        op: "check",
        key: { pk: `COGNITO#${login.cognitoSub}`, sk: "COGNITO" },
        condition: cond.and(cond.exists("pk"), cond.eq("user_id", owner), cond.eq("bound_auth_time", subject.row.bound_auth_time)),
        onConflict: "state_mismatch",
      };
      deps.log?.info("サインインを処理した", { result: "existing" });
      return { result: succeeded(owner), writes: [stillBound] };
    }

    // 付け替え。連携の解除が途中のログインは付け替えない（作り直された Cognito の利用者を、解除の途中のログインへ結ばない）
    const reservation = await load(ctx.db, loginDeleteCodec, { pk: `USER#${owner}`, sk: "LOGIN_DELETE" });
    if (reservation !== null && reservation.row.idp === login.idp && reservation.row.subject === login.subject) {
      deps.log?.info("サインインを断った", { result: "rejected", reason: "unlink_reserved" });
      return reject();
    }
    const [loginRow, previousBinding, user] = await Promise.all([
      load(ctx.db, loginCodec, { pk: `USER#${owner}`, sk: `LOGIN#${login.idp}#${login.subject}` }),
      load(ctx.db, cognitoSubjectCodec, { pk: `COGNITO#${subject.row.cognito_sub}`, sk: "COGNITO" }),
      load(ctx.db, userCodec, { pk: `USER#${owner}`, sk: "USER" }),
    ]);
    if (loginRow === null || user === null) {
      deps.log?.warn("サインインを断った", { result: "rejected", reason: "rows_missing" });
      return reject();
    }
    deps.log?.info("サインインを処理した", { result: "relink" });
    return { result: succeeded(owner), writes: buildRelink(login, { subject, login: loginRow, previousBinding, user, reservation }, deps.clock.iso()) };
  };

// 既にある利用者のサインインし直し。Google のログインなら、hd を読み直して行へ写す（hd を保存する前に結んだログインにも入る）
async function signedIn(deps: UserModuleDeps, ctx: HandlerContext, principal: Extract<Principal, { kind: "human" }>): Promise<HandlerOutput> {
  const { userId } = principal;
  const user = await load(ctx.db, userCodec, { pk: `USER#${userId}`, sk: "USER" });
  if (user === null) {
    deps.log?.warn("サインインを断った", { result: "rejected", reason: "user_missing" });
    return reject();
  }
  const writes = await refreshHostedDomain(deps, ctx, principal);
  deps.log?.info("サインインを処理した", { result: "existing" });
  return { result: succeeded(userId), writes };
}

async function refreshHostedDomain(deps: UserModuleDeps, ctx: HandlerContext, { userId, cognitoSub }: Extract<Principal, { kind: "human" }>): Promise<TransactItem[]> {
  const binding = await load(ctx.db, cognitoSubjectCodec, { pk: `COGNITO#${cognitoSub}`, sk: "COGNITO" });
  if (binding === null || binding.row.idp !== "google") return [];
  const [login, pooled] = await Promise.all([
    load(ctx.db, loginCodec, { pk: `USER#${userId}`, sk: `LOGIN#google#${binding.row.subject}` }),
    // 読めなくてもサインインは通し、行は前の値のままにする（失敗は cognito-admin.ts が warn に出す）
    deps.cognito.getUser(binding.row.cognito_username).catch(() => null),
  ]);
  if (login === null || pooled === null || pooled.sub !== cognitoSub) return [];
  return buildHostedDomain(login, pooled.hostedDomain);
}

// 取り消しの行を、無いときだけ書く。revoked_at は今の時刻、expire_at は revoked_at に SESSION_REVOKED_KEEP_MS を足した時刻の秒。
// ctx.sessionRevokedAt があれば書かずに、その時刻を成功で返す（猶予の終わりの 1 秒前の送り直しも同じ時刻を返す）
export const sessionsDeleteHandler =
  (deps: UserModuleDeps): Handler =>
  async (_item, ctx) => {
    if (ctx.sessionRevokedAt !== null) return { result: { ok: true, item: { revoked_at: ctx.sessionRevokedAt } }, writes: [] };
    const { principal } = ctx;
    // ミッションの証明は、サインインのセッションを持たない。取り消すものが無いのに、成功と答えない
    if (principal.kind === "mission") return reject();
    if (principal.kind !== "human") throw new Error("人の主体だけが呼べる操作");
    const revokedAt = deps.clock.iso();
    const write = putIfAbsent({
      table: "users",
      item: rowToCreate(sessionRevocationCodec, {
        cognito_sub: principal.cognitoSub,
        session_id: principal.sessionId,
        revoked_at: revokedAt,
        expire_at: expireAtSeconds(Date.parse(revokedAt) + SESSION_REVOKED_KEEP_MS),
      }),
      // 並んだ取り消しに負けたときは、先に書かれた行の revoked_at を返す
      onConflict: "return_existing",
    });
    const { closeEditors } = deps;
    return {
      result: { ok: true, item: { revoked_at: revokedAt } },
      // 追加認証を通した状態・スマートフォンで確かめる依頼・登録し直しの途中も一緒に消す（docs/nd-factory/mfa.md の「保つ長さと単位」）
      writes: [write, ...dropSignInRows(principal)],
      // そのサインインで開いたセッションのエディターも切る。切れなくても、結んだ接続の 15 分の期限で中継が止める
      ...(closeEditors === undefined ? {} : { afterCommit: async () => void (await closeEditors(ctx.db, principal.userId, { cognitoSub: principal.cognitoSub, sessionId: principal.sessionId })) }),
      conflicts: [
        {
          existing: (row) => {
            const at = row === null ? undefined : row["revoked_at"];
            return typeof at === "string" ? { ok: true, item: { revoked_at: at } } : rejected;
          },
        },
      ],
    };
  };

