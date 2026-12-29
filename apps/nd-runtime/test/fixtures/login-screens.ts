// Claude Code 2.1.358 のログインの表示の見本（2026-12-28 に、ログインの無い設定で起こして取った。URL と確認コードは作り物に替えた）

export const LOGIN_URL_VALUE = "AbCdEfGh0123-StateValue-ZyXw";
export const LOGIN_CODE = "made-up-code-0123#state-4567";

export const LOGIN_METHOD = `
 Claude Code can be used with your Claude subscription or billed based on API usage through your
 Console account.

 Select login method:

 ❯ 1. Claude account with subscription · Individual, Team, or Enterprise

   2. Anthropic Console account · API usage billing

   3. 3rd-party platform · Bedrock, Microsoft Foundry, Google Vertex AI
`;

export const LOGIN_URL = `
 Browser didn't open? Use the URL below to sign in (c to copy)

https://claude.ai/oauth/authorize?${LOGIN_URL_VALUE}

 Paste code here if prompted

 > ${LOGIN_CODE}

 esc to go back
`;

export const LOGIN_ERROR = `
 ✘ OAuth error: That code wasn't accepted. It may be incomplete, expired, already used, or from an
   earlier sign-in attempt. Sign in again to get a new code.

 Press Enter to retry (esc to continue without logging in)
`;

/** 端末の幅で折り返した表示 */
export const wrappedAt = (screen: string, columns: number): string => screen.split("\n").flatMap((line) => line.match(new RegExp(`.{1,${columns}}`, "gu")) ?? [""]).join("\n");
