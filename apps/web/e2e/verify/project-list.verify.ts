import { test } from "@playwright/test";
import { LOGIN_ENV, readVerifyLogin } from "./login.ts";
import { checkProjectList } from "./project-list.ts";
import { withVerifySession } from "./session.ts";

// #970 の確かめ: プロジェクトを作ると、再読み込みせずに一覧へ出る。手順は project-list.ts にある。
// 証拠（スクリーンショットと API の応答）は VERIFY_EVIDENCE_DIR（無ければ一時の場所）に置き、場所を出す

test("#970 プロジェクトを作ると、再読み込みせずに一覧へ出る", async () => {
  const login = await readVerifyLogin(process.env);
  test.skip(login === null, `${LOGIN_ENV} を渡したセッションだけで動かす`);

  await withVerifySession(login!, async (session) => {
    const { dir, api } = await checkProjectList(session, process.env["VERIFY_EVIDENCE_DIR"]);
    process.stdout.write(`証拠: ${dir}（API の応答は ${api}）\n止めた要求の起点: ${session.blocked.join(", ") || "無し"}\n`);
  });
});
