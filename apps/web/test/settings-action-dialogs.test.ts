// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// useSettingsAction の押下は、照合できない間にフロントが確かめても送ってよいと決められなければ、送らずにダイアログで聞く（ask）。
// ダイアログを置き忘れた部品は、押しても何も起きない（#687）。部品ごとに、ダイアログを置いているかを確かめる

const SRC = resolve(import.meta.dirname, "../src");
// 照合できない間に聞く部品（shared/settings-parts.tsx）
const DIALOG = /<(AskDialog|WriteDialogs)\b/;

// トップレベルの関数（部品）ごとに分け、useSettingsAction を呼ぶのにダイアログを置かない関数の名前を返す。
// 口を返すフック（use で始まる関数）は、同じファイルの部品がダイアログを置けばよい
function missingDialogs(source: string): string[] {
  const starts = [...source.matchAll(/^(?:export )?function (\w+)/gm)];
  return starts.flatMap((m, k) => {
    const name = m[1]!;
    const body = source.slice(m.index, starts[k + 1]?.index ?? source.length);
    const placed = DIALOG.test(name.startsWith("use") ? source : body);
    return /\buseSettingsAction\(/.test(body) && !placed ? [name] : [];
  });
}

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });

describe("useSettingsAction を使う部品の確認のダイアログ", () => {
  it("置き忘れた部品を名前で見つける", () => {
    const source = [
      "export function Placed() {\n  const action = useSettingsAction(client, io, options);\n  return <AskDialog action={action} />;\n}",
      "function Missing() {\n  const action = useSettingsAction(client, io, options);\n  return <p>{action.note}</p>;\n}",
      "function Both() {\n  const action = useSettingsAction(client, io, options);\n  return <WriteDialogs action={action} anew={false} onAnew={go} onClose={close} />;\n}",
      "function Child({ action }: { action: SettingsAction }) {\n  return <p>{action.note}</p>;\n}",
    ].join("\n\n");
    expect(missingDialogs(source)).toEqual(["Missing"]);
    // フックは、同じファイルの部品がダイアログを置けば通り、どこにも無ければ落ちる
    const hook = "export function useControl() {\n  return useSettingsAction(client, io, options);\n}";
    expect(missingDialogs(`${hook}\n\nfunction Notices({ action }) {\n  return <AskDialog action={action} />;\n}`)).toEqual([]);
    expect(missingDialogs(hook)).toEqual(["useControl"]);
  });

  it("フロントのどの部品も、useSettingsAction を使うなら確認のダイアログを置く", () => {
    const files = sources(SRC).filter((path) => /\buseSettingsAction\(/.test(readFileSync(path, "utf8")));
    // 走査が空振りしていないこと（GitHub App を結ぶ欄も対象に入る）
    expect(files.map((path) => relative(SRC, path))).toContain("screens/project-new-github.tsx");
    const missing = files.flatMap((path) => missingDialogs(readFileSync(path, "utf8")).map((name) => `${relative(SRC, path)}: ${name}`));
    expect(missing).toEqual([]);
  });
});
