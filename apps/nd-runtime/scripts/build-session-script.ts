import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// セッションのコンテナの中の手順（session/session.sh）を、session/parts/ の断片から組み立てる（docs/nd-factory/detail/session-scripts.md の「コンテナの中の手順の組み立て」）。
// コンテナへは 1 つのファイルで渡すので、分けたまま読み込まない

const SESSION_DIR = fileURLToPath(new URL("../session", import.meta.url));

type Part = { file: string; name: string; text: string };

async function partsIn(dir: string, form: RegExp): Promise<Part[]> {
  return await Promise.all(
    (await readdir(dir)).sort().map(async (file) => {
      const name = form.exec(file)?.[1];
      if (name === undefined) throw new Error(`置き場に合わない名前のファイル: ${join(dir, file)}`);
      const text = await readFile(join(dir, file), "utf8");
      if (!text.endsWith("\n")) throw new Error(`最後の行に改行が無い: ${join(dir, file)}`);
      return { file, name, text };
    }),
  );
}

// コマンドの断片は case の枝 1 つで、初めの行（注釈の後）がファイルの名前と同じ名前で始まり、`;;` で終わる。後ろに別名を並べてよい
function namesOf({ file, name, text }: Part): string[] {
  const label = /^(?:#.*\n|\n)*([a-z][a-z0-9 |-]*)\)/.exec(text)?.[1]?.split(" | ") ?? [];
  if (label[0] !== name || !text.endsWith(";;\n")) throw new Error(`コマンドの断片は「${name})」で始め、「;;」で終える: ${file}`);
  return label;
}

export async function buildSessionScript(mode: "write" | "check", dir = SESSION_DIR): Promise<void> {
  const parts = join(dir, "parts");
  const head = await readFile(join(parts, "head.sh"), "utf8");
  const shared = await partsIn(join(parts, "shared"), /^([a-z][a-z0-9-]*)\.sh$/);
  const guides = await partsIn(join(parts, "guides"), /^\d{4}-([a-z][a-z0-9-]*)\.sh$/);
  const commands = await partsIn(join(parts, "commands"), /^([a-z][a-z0-9-]*)\.sh$/);
  const tellers = guides.map(({ file, name, text }) => {
    const teller = `tell_${name.replaceAll("-", "_")}`;
    if (!text.includes(`\n${teller}() {`)) throw new Error(`案内の断片に ${teller} が無い: ${file}`);
    return teller;
  });
  const names = commands.flatMap(namesOf);
  const repeated = [...names, ...tellers].filter((name, i, all) => all.indexOf(name) !== i);
  if (repeated.length > 0) throw new Error(`同じ名前の断片が 2 つある: ${repeated.join("・")}`);
  const text = [
    "#!/bin/bash\n# session/parts/ から scripts/build-session-script.ts が作る。手で直さない\n",
    head,
    ...[...shared, ...guides].map((part) => part.text),
    "# 会話に渡す案内の全体。$1 はミッションのセッションか相談のテーマの ID（どちらでもなければ空）、$2 は theme.md の案を置くフォルダ。$3 が butler ならバトラーに渡す\n",
    `session_guide() {\n${tellers.map((teller) => `  ${teller} "$1" "\${2-}" "\${3-}"\n`).join("")}}\n\n`,
    `case "\${1-}" in\n`,
    ...commands.map((part) => `${part.text}\n`),
    `*) fail 2 "知らない手順: \${1-}" ;;\nesac\n`,
  ].join("");
  const output = join(dir, "session.sh");
  if (mode === "write") await writeFile(output, text);
  else if ((await readFile(output, "utf8").catch(() => "")) !== text) throw new Error(`生成物が古い: ${output}（npm run generate で直す）`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await buildSessionScript(process.argv[2] === "check" ? "check" : "write");
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
