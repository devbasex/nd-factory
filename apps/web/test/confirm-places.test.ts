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
  "app/signout-screens.tsx signout.confirmTitle",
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
  "screens/secret-shares.tsx screens.secrets.shares.stopTitle",
  "screens/secrets.tsx screens.secrets.deleteTitle",
  "screens/shared/connected-detach.tsx local.detach.connected.confirm.title",
  "screens/shared/decision.tsx write.resume.title",
  "screens/shared/local-envs.tsx local.env.remove.title",
  "screens/shared/settings-parts.tsx title",
  "screens/shared/settings-parts.tsx write.resume.title",
  "screens/project-transfer-row.tsx screens.team.accept.title",
  "screens/team-connectors.tsx screens.connectors.team.deleteTitle",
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

  it("やめると決めた確認はすべて外れ、やめる途中の確認の部品（RetiringConfirmDialog）を使う所が無い", () => {
    expect(placesOf(uses, "RetiringConfirmDialog")).toEqual([]);
  });

  it("選ぶ・入力するダイアログを、元に戻せない操作の確認に使わない", () => {
    expect(uses.filter((use) => use.tag === "FormDialog" && use.danger).map((use) => use.place)).toEqual([]);
  });
});
