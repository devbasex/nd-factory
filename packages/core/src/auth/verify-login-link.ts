import type { Id } from "../ids.ts";
import { errorNameOf } from "../log.ts";
import { loginOf, type AuthDeps, type CognitoLogin } from "./authenticate.ts";

// つなぐログインの access token の照合（docs/nd-factory/detail/signin.md の「ログインをつなぐ」）。
// logins.create の交換のアイテムが、認可コードの交換で得た access token をここへ渡し、つなぐ主体を得る。結ぶのはここではなく、確定のアイテムだけである。
// 検証と IdP の主体の取得は人の token と同じ部品（Cognito の検証と loginOf）を使い、流れの照合（新しさ・開始の時刻・選んだ IdP・表示の名前）と、
// 結んである利用者の引き当てだけをここで足す。結んであっても断らず owner に返し、今の利用者か・移せるかは呼び手が決める（#720 のログインの移し）

// 流れの行から受ける照合の値。idp は流れの行の idp（認可の URL の identity_provider はブラウザーの側で変えられるため、選んだ IdP を照合する）、
// startedAt は流れの行の created_at を秒に切り捨てた値（流れを始める前のサインインを、Cognito の既存のブラウザーセッションが返しても通さない）
export type LinkExpectation = { readonly idp: "google" | "github"; readonly startedAt: number };

export type LinkRejection = "link_invalid" | "already_linked" | "account_unidentifiable" | "unavailable";

export type LinkVerdict =
  // owner は、つなぐ主体を既に結んである利用者（対応の行の利用者）。結んでいなければ持たない
  | { readonly ok: true; readonly login: CognitoLogin; readonly accountLabel: string; readonly emailVerified: boolean; readonly owner?: Id<"usr"> }
  | { readonly ok: false; readonly reason: LinkRejection };

const reject = (reason: LinkRejection): LinkVerdict => ({ ok: false, reason });

// 外れの内訳はログにだけ出す（応答は理由の 4 つへまとめる）。token・メールアドレス・username は出さない
async function verify(loginToken: string, expected: LinkExpectation, deps: AuthDeps): Promise<{ verdict: LinkVerdict; fault: string }> {
  if (deps.cognito === null) return { verdict: reject("link_invalid"), fault: "endpoint" };
  const checked = await deps.cognito(loginToken, deps.clock.epochMs(), 0);
  if (!checked.ok) return checked.reason === "unavailable" ? { verdict: reject("unavailable"), fault: checked.cause } : { verdict: reject("link_invalid"), fault: checked.fault };
  const claims = checked.value;
  // 流れを始める前のサインインは通さない
  if (claims.authTime < expected.startedAt) return { verdict: reject("link_invalid"), fault: "before_started" };
  // 新しさ（LOGIN_BIND_FRESH_MS）と、利用者プールの利用者が token の sub と同じことの照合は、人の token と同じ部品に任せる
  const identified = await loginOf(claims, deps);
  if (!identified.ok) return identified.reason === "unavailable" ? { verdict: reject("unavailable"), fault: identified.cause } : { verdict: reject("link_invalid"), fault: identified.fault };
  const login = identified.value;
  // 選んだ IdP と違うことは、既に結んだことより先に照合する（両方に当たれば link_invalid。流れを外れた戻りに選び直しの案内を出さない）
  if (login.idp !== expected.idp) return { verdict: reject("link_invalid"), fault: "idp_mismatch" };
  // ほかの照合を通っても表示の名前が無ければ、利用者がどのアカウントかを確認できないため確定へ進めない（結んであるアカウントを移すときも同じ）
  if (login.accountLabel === null) return { verdict: reject("account_unidentifiable"), fault: "no_email" };
  const binding = await deps.readers.userOfSubject(login.cognitoSub);
  const owner = binding === null ? {} : { owner: binding.userId };
  return { verdict: { ok: true, login, accountLabel: login.accountLabel, emailVerified: login.emailVerified, ...owner }, fault: "" };
}

export async function verifyLoginToLink(loginToken: string, expected: LinkExpectation, deps: AuthDeps): Promise<LinkVerdict> {
  let result: { verdict: LinkVerdict; fault: string };
  try {
    result = await verify(loginToken, expected, deps);
  } catch (error) {
    // 表か利用者プールの読みの失敗
    result = { verdict: reject("unavailable"), fault: errorNameOf(error) };
  }
  const { verdict, fault } = result;
  if (verdict.ok) {
    // 結んである利用者の ID は出さず、結んであるかだけを出す
    deps.log?.info("つなぐログインを照合した", { result: "ok", idp: verdict.login.idp, bound: verdict.owner !== undefined });
  } else if (verdict.reason === "unavailable") {
    deps.log?.warn("つなぐログインの照合の依存先に届かない", { result: "unavailable", error: fault });
  } else {
    deps.log?.info("つなぐログインを照合で断った", { result: verdict.reason, fault });
  }
  return verdict;
}
