import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { hookCommand } from "../../src/hook.ts";

// セッションのコンテナの中でテストを流すと、session.sh と hook が既定で読む /opt/nd-session と /work に、そのセッションの本物のファイルがある（#3750）。
// 本物を読まず、消しもしないよう、置き場をテストのフォルダーの中へ向ける。ファイルは置かないので、置き場の無い CI と同じ動きになる

const SCRIPT_TEXT = readFileSync(fileURLToPath(new URL("../../session/session.sh", import.meta.url)), "utf8");

/** session.sh が既定で /opt/nd-session から読むファイルを、すべて `dir` の中へ向ける環境変数。変数の名前は session.sh の既定から拾う */
export const scriptPlaces = (dir: string): Record<string, string> =>
  Object.fromEntries([...SCRIPT_TEXT.matchAll(/\$\{(ND_[A-Z_]+):-\/opt\/nd-session\/([^}]+)\}/g)].map(([, name = "", file = ""]) => [name, join(dir, "container-files", file)]));

type HookOptions = NonNullable<Parameters<typeof hookCommand>[3]>;

/** hook が既定でコンテナから読むか消すファイルを、すべて `dir` の中へ向ける引数 */
export const hookPlaces = (dir: string): Required<Pick<HookOptions, "numbersFile" | "projectFile" | "languageFile" | "awaitingFile" | "workDir">> => {
  const at = (name: string): string => join(dir, "container-files", name);
  return { numbersFile: at("session-numbers.json"), projectFile: at("project.json"), languageFile: at("language.json"), awaitingFile: at("awaiting-conversation"), workDir: at("work") };
};
