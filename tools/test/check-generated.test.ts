import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { useTempTree } from "./support/temp-tree.ts";

// 生成物の検査を 1 つの Node.js にまとめても、どのスクリプトも飛ばさないこと（#4263）
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const RUNNER = join(ROOT, "tools/checks/src/check-generated.ts");
const { scripts } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: Record<"generate" | "generate:check", string> };
const { makeTree } = useTempTree("check-generated-");

/** 生成のスクリプトと同じく、自分が直に起こされたときだけ動き、名前と引数を出すスクリプト */
const script = (name: string, { head = "", end = "" } = {}) =>
  `${head}import { fileURLToPath } from "node:url";\nexport const name = "${name}";\nif (process.argv[1] === fileURLToPath(import.meta.url)) {\n  console.log(name, process.argv[2]);\n  ${end}\n}\n`;

function run(files: Record<string, string>, order: string[]) {
  const { status, stdout } = spawnSync(process.execPath, [RUNNER, ...order], { cwd: makeTree({ "package.json": '{ "type": "module" }', ...files }), encoding: "utf8" });
  return { status, ran: stdout.split("\n").filter(Boolean) };
}

describe("npm run generate:check", () => {
  it("npm run generate が作るものを、どれも同じ順で検査する", () => {
    const written = [...scripts.generate.matchAll(/node (\S+) write/g)].map(([, path]) => path);
    expect(written.length).toBeGreaterThan(0);
    expect(scripts["generate:check"].split(" ")).toEqual(["node", "tools/checks/src/check-generated.ts", ...written]);
  });

  it("前のスクリプトが import したスクリプトも、飛ばさずに動かす", () => {
    const files = { "a.ts": script("a", { head: 'import "./b.ts";\n' }), "b.ts": script("b") };
    expect(run(files, ["a.ts", "b.ts"])).toEqual({ status: 0, ran: ["a check", "b check"] });
  });

  it.each([
    ["終了コードを立てた", "process.exitCode = 1;"],
    ["投げた", 'throw new Error("古い");'],
  ])("スクリプトが%sら、後を動かさずに落ちる", (_, end) => {
    const files = { "a.ts": script("a"), "b.ts": script("b", { end }), "c.ts": script("c") };
    expect(run(files, ["a.ts", "b.ts", "c.ts"])).toEqual({ status: 1, ran: ["a check", "b check"] });
  });

  it("スクリプトを渡さなければ落ちる", () => {
    expect(run({}, []).status).toBe(1);
  });
});
