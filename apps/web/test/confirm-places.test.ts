// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// 確認の部品を使う所を数え上げ、設計で決めた一覧（docs/nd-factory/fewer-actions.md の「確認の一覧」）と照らす。
// 元に戻せる操作に確認を足すと、ここで落ちる。1 行は「ファイル 題の文言のキー」で、題がキーでなければ式をそのまま書く

const SRC = resolve(import.meta.dirname, "../src");

/** 残すと決めた確認（ConfirmDialog）。戻せない理由は、使う所の reason が持つ */
const KEPT = [
  "app/App.tsx signout.confirmTitle",
  "app/device-problem.tsx device.owner.action",
  "screens/held-list.tsx held.discardTitle",
  "screens/local/editor-files.tsx local.editor.close.title",
  "screens/local/past-sessions.tsx local.past.confirm.title",
  "screens/local/session-left.tsx local.move.left.confirm.title",
  "screens/local/session-control.tsx local.control.confirm.${title}.title",
  // PC の登録の解除と、無くした・壊れた PC の切り離し
  "screens/me-machines.tsx removal.title",
  "screens/me.tsx screens.me.delegations.revokeTitle",
  "screens/me.tsx screens.me.link.title",
  "screens/me.tsx settings.me.deleteTitle",
  "screens/me.tsx settings.me.leaveTitle",
  "screens/project-repositories.tsx screens.projectSettings.remove.title",
  "screens/project-settings.tsx screens.projectSettings.archive.title",
  "screens/project-settings.tsx screens.projectSettings.transfer.title",
  "screens/secrets.tsx screens.secrets.deleteTitle",
  "screens/shared/decision.tsx write.resume.title",
  "screens/shared/settings-parts.tsx title",
  "screens/shared/settings-parts.tsx write.resume.title",
  "screens/project-transfer-row.tsx screens.team.accept.title",
  "screens/team.tsx screens.team.remove.title",
  "screens/team.tsx settings.team.deleteTitle",
  "screens/work/ndf-home-backup.tsx screens.work.backup.overwrite.title",
  "screens/work/ndf-home-now.tsx ${words}.title",
  "ui/external-link-dialog.tsx externalLink.title",
];

type Use = { tag: string; place: string; danger: boolean; reason: string | null };

function dialogsIn(file: string, text: string): Use[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: Use[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const attribute = (name: string) => node.attributes.properties.filter(ts.isJsxAttribute).find((a) => a.name.getText() === name);
      const value = attribute("title")?.initializer;
      const title = value !== undefined && ts.isJsxExpression(value) ? value.expression : value;
      const key = title !== undefined && ts.isCallExpression(title) ? title.arguments[0] : title;
      const reason = attribute("reason")?.initializer;
      found.push({
        tag: node.tagName.getText(),
        place: `${file} ${key?.getText().replace(/^["'`]|["'`]$/g, "") ?? "（題なし）"}`,
        danger: attribute("danger") !== undefined,
        reason: reason === undefined ? null : reason.getText().replace(/^["'{]|["'}]$/g, ""),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const placesOf = (uses: readonly Use[], tag: string) => uses.filter((use) => use.tag === tag).map((use) => use.place).sort();

describe("確認の部品を使う所", () => {
  const uses = readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".tsx"))
    .flatMap((file) => dialogsIn(file, readFileSync(join(SRC, file), "utf8")));

  it("題の書き方によらず、使う所を 1 つずつ数える", () => {
    const text = 'const a = <><ConfirmDialog title={t("a.title", { n: 1 })} /><ConfirmDialog title={title}>文</ConfirmDialog><ConfirmDialog title="題" /><ConfirmDialog {...props} /><FormDialog title={t("b")} danger /></>;';
    expect(placesOf(dialogsIn("x.tsx", text), "ConfirmDialog")).toEqual(["x.tsx a.title", "x.tsx title", "x.tsx 題", "x.tsx （題なし）"].sort());
    expect(dialogsIn("x.tsx", text).filter((use) => use.danger).map((use) => use.tag)).toEqual(["FormDialog"]);
  });

  it("残すと決めた確認の一覧と一致する", () => {
    expect(placesOf(uses, "ConfirmDialog")).toEqual([...KEPT].sort());
  });

  it("残す確認は、どれも戻せない理由を書いて使う（#1543）", () => {
    expect(uses.filter((use) => use.tag === "ConfirmDialog" && use.reason === null).map((use) => use.place)).toEqual([]);
    expect(dialogsIn("x.tsx", '<><ConfirmDialog reason="lost" title="a" /><ConfirmDialog title="b" /></>').map((use) => use.reason)).toEqual(["lost", null]);
  });

  it("やめた確認は、確認の部品を使う所に残っていない（#1543・#1544）", () => {
    const retired = ["screens/me-machines.tsx screens.me.machines.teams.offTitle", "screens/me-ndf-auths.tsx settings.machines.auth.removeTitle", "screens/ndf-settings-edit.tsx settings.ndf.edit.removeTitle"];
    expect(uses.filter((use) => retired.includes(use.place))).toEqual([]);
  });

  it("チームとプロジェクトでやめた確認（使用中のリポジトリを外す・移管の取り消し・招待の取り下げ・チームの切り替え・入力の途中でやめる）は、確認の部品を使う所に残っていない（#1545）", () => {
    const retired = [
      "screens/project-new-github.tsx screens.projectNew.github.losing.title",
      "screens/project-settings.tsx screens.projectSettings.withdraw.title",
      "screens/settings/settings-pane.tsx settings.cancel.title",
      "screens/team.tsx screens.team.withdraw.title",
      "screens/team.tsx settings.team.discard.title",
    ];
    expect(uses.filter((use) => retired.includes(use.place))).toEqual([]);
    // 書きかけを戻せるようにした所は、確認のダイアログをどれも使わない
    expect(uses.filter((use) => use.tag.endsWith("ConfirmDialog") && /^screens\/(project-new|project-new-github|settings\/settings-pane)\.tsx /.test(use.place)).map((use) => use.place)).toEqual([]);
  });

  it("チームの削除・メンバーの削除・移管の依頼と受け入れ・永久にアーカイブの確認は残り、戻せない理由が付いている（#1545）", () => {
    const kept = {
      "screens/team.tsx settings.team.deleteTitle": "lost",
      "screens/team.tsx screens.team.remove.title": "needs_others",
      "screens/project-settings.tsx screens.projectSettings.transfer.title": "needs_others",
      "screens/project-transfer-row.tsx screens.team.accept.title": "needs_others",
      "screens/project-settings.tsx screens.projectSettings.archive.title": "lost",
    };
    const found = Object.fromEntries(uses.filter((use) => use.tag === "ConfirmDialog" && use.place in kept).map((use) => [use.place, use.reason]));
    expect(found).toEqual(kept);
  });

  it("リポジトリの削除の確認は 1 か所だけで、ほかのオーナーの操作が要るという理由を持つ（#2318）", () => {
    expect(uses.filter((use) => use.tag === "ConfirmDialog" && use.place.startsWith("screens/project-repositories.tsx ")).map((use) => [use.place.split(" ")[1], use.reason])).toEqual([["screens.projectSettings.remove.title", "needs_others"]]);
  });

  it("通知・サインイン方法・利用量の、やめた確認は確認の部品を使う所に残っていない（#1546）", () => {
    const retired = [
      "screens/me-notifications.tsx screens.me.targets.removeTitle",
      "screens/me-notifications.tsx screens.me.targets.showDetailsTitle",
      "screens/me.tsx screens.me.logins.removeTitle",
      "screens/usage.tsx screens.usage.below.title",
    ];
    expect(uses.filter((use) => retired.includes(use.place))).toEqual([]);
  });

  it("条件によって残す確認（別のユーザーから移す・送っていない操作を破棄するサインアウトとサインインし直し）は、戻せない理由を持つ（#1546）", () => {
    const conditional = ["app/App.tsx signout.confirmTitle", "app/device-problem.tsx device.owner.action", "screens/me.tsx screens.me.link.title"];
    expect(uses.filter((use) => conditional.includes(use.place)).map((use) => [use.tag, use.reason])).toEqual(conditional.map(() => ["ConfirmDialog", "lost"]));
  });

  it("やめると決めた確認はすべて外れ、やめる途中の確認の部品（RetiringConfirmDialog）を使う所が無い", () => {
    expect(placesOf(uses, "RetiringConfirmDialog")).toEqual([]);
  });

  it("選ぶ・入力するダイアログを、元に戻せない操作の確認に使わない", () => {
    expect(uses.filter((use) => use.tag === "FormDialog" && use.danger).map((use) => use.place)).toEqual([]);
  });
});
