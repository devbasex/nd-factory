import { loginOf, type AuthDeps, type CognitoLogin } from "./authenticate.ts";

// つなぐログインの access token の照合（docs/design/detail.md の「認証」の verifyLoginToLink）。
// logins.create の交換のアイテムが、認可コードの交換で得た access token をここへ渡し、つなぐ主体を得る。結ぶのはここではなく、確定のアイテムだけである。
// 検証と IdP の主体の取得は人の token と同じ部品（Cognito の検証と loginOf）を使い、流れの照合（新しさ・開始の時刻・選んだ IdP・結んでいないこと・表示の名前）だけをここで足す

// 流れの行から受ける照合の値。idp は流れの行の idp（認可の URL の identity_provider はブラウザーの側で変えられるため、選んだ IdP を照合する）、
// startedAt は流れの行の created_at を秒に切り捨てた値（流れを始める前のサインインを、Cognito の既存のブラウザーセッションが返しても通さない）
export type LinkExpectation = { readonly idp: "google" | "github"; readonly startedAt: number };

export type LinkRejection = "link_invalid" | "already_linked" | "account_unidentifiable" | "unavailable";

export type LinkVerdict =
  | { readonly ok: true; readonly login: CognitoLogin; readonly accountLabel: string; readonly emailVerified: boolean }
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
  const binding = await deps.readers.userOfSubject(login.cognitoSub);
  if (binding !== null) return { verdict: reject("already_linked"), fault: "already_linked" };
  // ほかの照合を通っても表示の名前が無ければ、利用者がどのアカウントかを確認できないため確定へ進めない
  if (login.accountLabel === null) return { verdict: reject("account_unidentifiable"), fault: "no_email" };
  return { verdict: { ok: true, login, accountLabel: login.accountLabel, emailVerified: login.emailVerified }, fault: "" };
}

export async function verifyLoginToLink(loginToken: string, expected: LinkExpectation, deps: AuthDeps): Promise<LinkVerdict> {
  let result: { verdict: LinkVerdict; fault: string };
  try {
    result = await verify(loginToken, expected, deps);
  } catch (error) {
    // 表か利用者プールの読みの失敗
    result = { verdict: reject("unavailable"), fault: error instanceof Error ? error.name : "unknown" };
  }
  const { verdict, fault } = result;
  if (verdict.ok) {
    deps.log?.info("つなぐログインを照合した", { result: "ok", idp: verdict.login.idp });
  } else if (verdict.reason === "unavailable") {
    deps.log?.warn("つなぐログインの照合の依存先に届かない", { result: "unavailable", error: fault });
  } else {
    deps.log?.info("つなぐログインを照合で断った", { result: verdict.reason, fault });
  }
  return verdict;
}
