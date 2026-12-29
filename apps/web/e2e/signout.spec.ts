import { expect, test } from "@playwright/test";
import { fakeSignout, signIn, stubNetwork } from "./support/network.ts";

// サインアウトの主な流れ。本番の配信物を、利用者プールと API をネットワークの手前で差し替えて通し、Cognito の /logout へ移って戻る。
// 送っていない操作があるときの確認（docs/nd-factory/fewer-actions.md の「確認の一覧」31。#1546）は test/signout-screens.test.tsx が見る

test.skip(({ viewport }) => viewport!.width !== 1280, "流れは幅で変わらないので、1 つの枠だけで見る");

test("送っていない操作が無ければ、確認のダイアログを出さずにすぐサインアウトし、サインインのページへ戻る", async ({ page, baseURL }) => {
  const rec = await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await fakeSignout(page);
  await signIn(page, "/me?item=teams");
  const signout = page.locator('main [data-part="signout"]').getByRole("button", { name: "サインアウト", exact: true });
  // サインインの移動が終わってから、端末のデータを開き終えるのを待つ
  await expect(signout).toBeEnabled({ timeout: 10_000 });
  await signout.click();
  await expect(page).toHaveURL(`${baseURL}/signed-out`);
  await expect(page.getByRole("button", { name: "Google でサインイン" })).toBeVisible();
  expect(rec.logout).toHaveLength(1);
});
