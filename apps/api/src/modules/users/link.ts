import { createHash } from "node:crypto";
import { IDEMPOTENCY_TTL_SECONDS } from "@nd-factory/contracts/operation";
import { itemFingerprintOf } from "@nd-factory/contracts/request-body";
import { rowReplaceOf } from "@nd-factory/contracts/row-codec";
import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { loginLinkCodec, userCodec, type LoginLinkRow, type UserRow } from "@nd-factory/contracts/rows/users";
import { cond, putIfAbsent, replaceIfVersion, rowToCreate } from "@nd-factory/core/conditional-write";
import type { Row } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput, WriteConflict } from "@nd-factory/core/dispatch";
import { newCodeVerifier, newIdempotencyKey, type Id } from "@nd-factory/core/ids";
import type { UserModuleDeps } from "./index.ts";
import { load } from "./load.ts";
import { buildMove, readMove, remainingOf, type MoveBlocker } from "./move.ts";
import { buildLink, type ConfirmedLink, type Loaded } from "./writes.ts";

// login_links.create・logins.create（詳細設計「利用者のモジュール」、全体の詳細設計の verifyLoginToLink の (1)〜(5)）。
// 流れの行（USER#<利用者> / LINK#<流れの ID>）を open で書き、交換のアイテムが verified へ、確定のアイテムが結ぶのと同じトランザクションで used へ進める。
// ログには結果の種類だけを出す（token・code・code_verifier・メールアドレス・IdP の主体は出さない）

// 流れの行の期限（作成から。確定を受け付ける期限 expires_at）
export const LOGIN_LINK_TTL_MS = 600_000;

// 連携専用の戻り先（通常のサインインの戻り先 / と分ける）
const RETURN_PATH = "/me/logins/return";

const failure = (status: number, reason: string) => ({ ok: false, status, reason }) as const;
const LINK_INVALID = failure(409, "link_invalid");
const ALREADY_LINKED = failure(409, "already_linked");
const NOT_MOVABLE = failure(409, "login_not_movable");

const reject = (reason: "link_invalid" | "already_linked" | "account_unidentifiable" | "login_not_movable"): HandlerOutput => ({ result: failure(409, reason), writes: [] });

const redirectUriOf = (deps: UserModuleDeps): string => `${deps.config.webOrigin}${RETURN_PATH}`;

// 交換のアイテムか確定のアイテムか（contracts の操作の定義の和）
type ExchangeItem = { readonly state: string; readonly code: string; readonly idempotency_key: string };
type ConfirmItem = { readonly state: string; readonly confirm: true; readonly idempotency_key: string };

export const loginLinksCreateHandler =
  (deps: UserModuleDeps): Handler =>
  async (item, ctx) => {
    const { principal } = ctx;
    if (principal.kind !== "human") throw new Error("人の主体だけが呼べる操作");
    const { idp } = item as { idp: "google" | "github" };
    if (!deps.config.enabledIdps.includes(idp)) {
      deps.log?.info("連携の流れを断った", { result: "rejected", reason: "idp_disabled" });
      return reject("link_invalid");
    }
    // 流れの ID は冪等キーと同じ形（UUIDv7）。認可の URL の state になる
    const linkId = newIdempotencyKey(deps.clock);
    const codeVerifier = newCodeVerifier();
    const nowMs = deps.clock.epochMs();
    const expiresMs = nowMs + LOGIN_LINK_TTL_MS;
    const row = rowToCreate(loginLinkCodec, {
      link_id: linkId,
      state: "open",
      created_at: deps.clock.iso(),
      user_id: principal.userId,
      session_sub: principal.cognitoSub,
      session_id: principal.sessionId,
      session_bound_auth_time: principal.boundAuthTime,
      idp,
      code_verifier: codeVerifier,
      expires_at: new Date(expiresMs).toISOString(),
      expire_at: expireAtSeconds(expiresMs),
      version: 1,
    });
    const params = new URLSearchParams({
      response_type: "code",
      client_id: deps.config.appClientId,
      redirect_uri: redirectUriOf(deps),
      scope: "openid",
      state: linkId,
      code_challenge: createHash("sha256").update(codeVerifier).digest("base64url"),
      code_challenge_method: "S256",
      identity_provider: deps.config.idpNames[idp],
    });
    const prompt = deps.config.loginPrompts[idp];
    if (prompt !== null) params.set("prompt", prompt);
    deps.log?.info("連携の流れを始めた", { result: "started", idp });
    return {
      result: { ok: true, item: { link_id: linkId, authorization_url: `${deps.config.authorizeUrl}?${params.toString()}` } },
      // 流れの ID は乱数で、無いときだけ書く条件が外れるのは実装の誤り（要求全体の 503）
      writes: [putIfAbsent({ table: "users", item: row, onConflict: "fail" })],
    };
  };

export const loginsCreateHandler =
  (deps: UserModuleDeps): Handler =>
  async (item, ctx) => {
    const { principal } = ctx;
    if (principal.kind !== "human") throw new Error("人の主体だけが呼べる操作");
    const input = item as ExchangeItem | ConfirmItem;
    const link = await load(ctx.db, loginLinkCodec, { pk: `USER#${principal.userId}`, sk: `LINK#${input.state}` });
    // 流れは、始めた利用者の始めたセッションのものに限る
    const mine =
      link !== null &&
      link.row.user_id === principal.userId &&
      link.row.session_sub === principal.cognitoSub &&
      link.row.session_id === principal.sessionId &&
      link.row.session_bound_auth_time === principal.boundAuthTime;
    if (!mine) {
      deps.log?.info("連携の流れを断った", { result: "rejected", reason: "link_invalid" });
      return reject("link_invalid");
    }
    return "confirm" in input ? confirmed(deps, ctx, link, input) : exchanged(deps, ctx, link, input);
  };

// 確認待ちの結果（交換のアイテムの成功の形）。結んでいない。remaining は、つなぐアカウントが別の利用者に結ばれているときだけ持つ（ログインの移し）
const pending = (row: LoginLinkRow, accountLabel: string, remaining?: readonly MoveBlocker[]): HandlerOutput => ({
  result: { ok: true, item: { idp: row.idp, account_label: accountLabel, linked: false, ...(remaining === undefined ? {} : { move: { remaining } }) } },
  writes: [],
});

// 移しの元の利用者に残っているもの。verified の行が移しの元を持たなければ undefined
const remainingFor = async (ctx: HandlerContext, row: LoginLinkRow): Promise<MoveBlocker[] | undefined> =>
  row.candidate_owner_id === undefined || row.candidate_idp === undefined || row.candidate_subject === undefined
    ? undefined
    : remainingOf(ctx.db, row.candidate_owner_id as Id<"usr">, { idp: row.candidate_idp, subject: row.candidate_subject });

// 交換のアイテム: open の流れを認可コードの交換と照合で verified へ進める。verified と used の行は、同じ冪等キーの送り直しへ初回の確認待ちを返す
async function exchanged(deps: UserModuleDeps, ctx: HandlerContext, link: Loaded<LoginLinkRow>, input: ExchangeItem): Promise<HandlerOutput> {
  const row = link.row;
  const nowMs = deps.clock.epochMs();
  if (row.state !== "open") {
    if (row.exchange_idempotency_key !== input.idempotency_key || row.account_label === undefined) return reject("link_invalid");
    // 冪等の行が先に消えた後の同じ鍵の別の中身を、元のアカウントの確認待ちで受けない
    if (row.exchange_fingerprint !== (await itemFingerprintOf(input))) return { result: failure(422, "idempotency_key_reused"), writes: [] };
    return pending(row, row.account_label, row.state === "verified" ? await remainingFor(ctx, row) : undefined);
  }
  if (Date.parse(row.expires_at) <= nowMs || row.code_verifier === undefined) {
    deps.log?.info("連携の交換を断った", { result: "rejected", reason: "link_expired" });
    return reject("link_invalid");
  }
  // 認可コードは 1 回だけ使える。交換が済んだ後の失敗は、流れを始め直す（トークンの端点が拒むと link_invalid）
  const token = await deps.link.exchange({ code: input.code, codeVerifier: row.code_verifier, redirectUri: redirectUriOf(deps) });
  if (!token.ok) {
    deps.log?.info("連携の交換を断った", { result: "rejected", reason: "code_rejected" });
    return reject("link_invalid");
  }
  const verdict = await deps.link.verify(token.accessToken, { idp: row.idp, startedAt: Math.floor(Date.parse(row.created_at) / 1000) });
  if (!verdict.ok) {
    if (verdict.reason === "unavailable") throw new Error("つなぐログインの照合の依存先に届かない");
    return reject(verdict.reason);
  }
  const { login, owner } = verdict;
  // 今の利用者に既に結んだアカウント
  if (owner === row.user_id) {
    deps.log?.info("連携の交換を断った", { result: "rejected", reason: "already_linked" });
    return reject("already_linked");
  }
  const { code_verifier: _verifier, ...kept } = row;
  const next: LoginLinkRow = {
    ...kept,
    state: "verified",
    exchange_idempotency_key: input.idempotency_key,
    exchange_fingerprint: await itemFingerprintOf(input),
    candidate_sub: login.cognitoSub,
    candidate_username: login.username,
    candidate_idp: login.idp,
    candidate_subject: login.subject,
    candidate_auth_time: new Date(login.authTime * 1000).toISOString(),
    ...(owner === undefined ? {} : { candidate_owner_id: owner }),
    account_label: verdict.accountLabel,
    // 確定の期限（expires_at）は変えず、送り直しの結果を残す長さへ延ばす
    expire_at: expireAtSeconds(nowMs + IDEMPOTENCY_TTL_SECONDS * 1000),
  };
  const write = replaceIfVersion({
    table: "users",
    item: rowReplaceOf(loginLinkCodec, link.raw, next) as Row,
    version: row.version,
    incarnation: row.incarnation,
    expect: { version: link.stored.version, incarnation: link.stored.incarnation },
    extra: cond.and(cond.eq("state", "open"), cond.gt("expires_at", deps.clock.iso())),
    onConflict: "state_mismatch",
  });
  // 別の利用者に結ばれたアカウントは、移しの元に残っているものを返す（空でなければ確定で断る）。利用者の ID は出さず、残っているものの種類だけを出す
  const remaining = owner === undefined ? undefined : await remainingOf(ctx.db, owner, login);
  deps.log?.info("連携の交換を処理した", { result: "verified", idp: login.idp, ...(remaining === undefined ? {} : { move_remaining: remaining }) });
  return { ...pending(row, verdict.accountLabel, remaining), writes: [write], conflicts: [{ result: LINK_INVALID }] };
}

// 確定のアイテム: 候補の利用者が利用者プールに残っていることを確かめ、結ぶ 5 件を返す
async function confirmed(deps: UserModuleDeps, ctx: HandlerContext, link: Loaded<LoginLinkRow>, input: ConfirmItem): Promise<HandlerOutput> {
  const row = link.row;
  const linked = (accountLabel: string, idp: LoginLinkRow["idp"]): HandlerOutput["result"] => ({ ok: true, item: { idp, account_label: accountLabel, linked: true } });
  if (row.state === "used") {
    if (row.used_idempotency_key !== input.idempotency_key || row.linked_idp === undefined || row.account_label === undefined) return reject("link_invalid");
    return { result: linked(row.account_label, row.linked_idp), writes: [] };
  }
  if (row.state !== "verified" || Date.parse(row.expires_at) <= deps.clock.epochMs() || row.candidate_username === undefined || row.candidate_idp === undefined || row.account_label === undefined) {
    deps.log?.info("連携の確定を断った", { result: "rejected", reason: "link_not_ready" });
    return reject("link_invalid");
  }
  // 交換の後に、候補の Cognito の利用者が消されたり作り直されたりしていれば結ばない
  const candidate = await deps.cognito.getUser(row.candidate_username);
  if (candidate === null || candidate.sub !== row.candidate_sub) {
    deps.log?.info("連携の確定を断った", { result: "rejected", reason: "candidate_gone" });
    return reject("link_invalid");
  }
  const user = await load(ctx.db, userCodec, { pk: `USER#${row.user_id}`, sk: "USER" });
  if (user === null) throw new Error("利用者の行が無い");
  const settled: ConfirmedLink = { idempotencyKey: input.idempotency_key, emailVerified: candidate.emailVerified, ...(candidate.hostedDomain === undefined ? {} : { hostedDomain: candidate.hostedDomain }) };
  if (row.candidate_owner_id !== undefined) return moved(deps, ctx, link, user, settled);
  const writes = buildLink(link, user, deps.clock.iso(), settled);
  // 並べた件の番号: 流れの行・ログインの組・一意の行・対応の行・利用者の行。利用者の行は外れたら組み直す
  const conflicts: (WriteConflict | undefined)[] = [{ result: LINK_INVALID }, { result: ALREADY_LINKED }, { result: ALREADY_LINKED }, { result: LINK_INVALID }, undefined];
  deps.log?.info("連携を確定した", { result: "linked", idp: row.candidate_idp });
  return { result: linked(row.account_label, row.candidate_idp), writes, conflicts };
}

// 確定のアイテムのうち、別の利用者に結ばれたアカウントのもの（ログインの移し）。確定の時に元の利用者が空かを読み直し、空でなければ 409 login_not_movable。
// 移す主体・メールアドレス・元の利用者の ID はログに出さない
async function moved(
  deps: UserModuleDeps,
  ctx: HandlerContext,
  link: Loaded<LoginLinkRow>,
  user: Loaded<UserRow>,
  settled: ConfirmedLink,
): Promise<HandlerOutput> {
  const row = link.row;
  const remaining = (await remainingFor(ctx, row)) ?? [];
  if (remaining.length > 0) {
    deps.log?.info("ログインの移しを断った", { result: "rejected", reason: "login_not_movable", remaining });
    return reject("login_not_movable");
  }
  const read = await readMove(ctx.db, row);
  if (read === null || row.account_label === undefined || row.candidate_idp === undefined) {
    deps.log?.info("ログインの移しを断った", { result: "rejected", reason: "owner_changed" });
    return reject("link_invalid");
  }
  const writes = buildMove(link, user, read, deps.clock.iso(), settled);
  // 並べた件の番号: 流れの行・ログインの組・一意の行・対応の行・利用者の行・元のログインの組・元の利用者の行・元の解除の予約の無いこと
  const conflicts: (WriteConflict | undefined)[] = [{ result: LINK_INVALID }, { result: ALREADY_LINKED }, { result: LINK_INVALID }, { result: LINK_INVALID }, undefined, { result: LINK_INVALID }, { result: LINK_INVALID }, { result: NOT_MOVABLE }];
  deps.log?.info("ログインを移した", { result: "moved", idp: row.candidate_idp });
  return { result: { ok: true, item: { idp: row.candidate_idp, account_label: row.account_label, linked: true } }, writes, conflicts };
}
