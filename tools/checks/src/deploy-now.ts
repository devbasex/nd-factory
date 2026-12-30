/**
 * 急ぎの反映（docs/nd-factory/deploy-batching.md の「急ぎの反映」）。
 *
 *     npm run --silent deploy-now -- <マージのコミット> --reason "<急ぐ理由>"
 *
 * まとめの入口で待っている反映が、渡したコミットを含むときだけ、まとめの関数を理由と一緒に呼んで、待たずに始める。
 * 反映するのは待っている実行だけで、コミットは選べない。反映の直前の検査は、いつもどおり通る。
 * 終了コード: 0 始めた・1 始めていない（理由を出す）・2 引数か環境変数が無い
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { type CommandRun, executionsOf, gateOf, readAws, runAws, runGit, Unreadable } from "./deploy-pipeline.ts";

const USAGE = '使い方: npm run --silent deploy-now -- <マージのコミット> --reason "<急ぐ理由>"';
const NOT_WAITING = "まとめの入口で待っている反映が無い。取るのが終わっていないか、もう反映が始まっているか、反映の要らないマージである";

const invocation = z.object({ FunctionError: z.string().optional() });
const answer = z.object({ opened: z.boolean(), why: z.string().optional() });
/** まとめの関数が開けなかった理由。鍵は infra/lib/deploy-gate.ts の why */
const REFUSED: Readonly<Record<string, string>> = {
  no_reason: "急ぐ理由が無い",
  already_open: "まとめの入口はもう開いている。待っている反映はそのまま始まる",
  held: "まとめの入口を人が止めているので、急ぎの反映では開けない",
  nothing_waiting: NOT_WAITING,
};

/** まとめの関数を呼び、入口を開けたか、開けなかった理由を返す。応答は、aws がファイルにだけ書く */
function invoke(aws: CommandRun, functionName: string, reason: string): z.infer<typeof answer> {
  const dir = mkdtempSync(join(tmpdir(), "deploy-now-"));
  try {
    const file = join(dir, "answer.json");
    const payload = JSON.stringify({ deployNow: { reason } });
    const { FunctionError } = readAws(aws, invocation, ["lambda", "invoke", "--function-name", functionName, "--cli-binary-format", "raw-in-base64-out", "--payload", payload, file]);
    if (FunctionError !== undefined) throw new Unreadable("まとめの関数が失敗した。関数のログを見る");
    return answer.parse(JSON.parse(readFileSync(file, "utf8")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 渡したコミットが待っている反映に入っていれば undefined、入っていなければ始めない理由 */
function refusal(aws: CommandRun, git: CommandRun, pipeline: string, commit: string, out: (line: string) => void): string | undefined {
  const { waiting } = gateOf(aws, pipeline);
  if (waiting === undefined) return NOT_WAITING;
  const target = executionsOf(aws, pipeline).find(({ id }) => id === waiting)?.commit;
  if (target === undefined) return "待っている反映のコミットを読めない";
  out(`待っている反映のコミット: ${target}`);
  const { status } = git(["merge-base", "--is-ancestor", commit, target]);
  if (status === 0) return undefined;
  if (status === 1) return "待っている反映は、渡したコミットを含まない。取るのが終わっていないか、反映の要らないマージである";
  return "渡したコミットか、待っている反映のコミットが手元に無い。git fetch origin を打つ";
}

export function mainDeployNow(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  deps: { aws?: CommandRun; git?: CommandRun; out?: (line: string) => void; err?: (line: string) => void } = {},
): 0 | 1 | 2 {
  const { aws = runAws, git = runGit, out = (line) => console.log(line), err = (line) => console.error(line) } = deps;
  let commit: string | undefined;
  let reason: string | undefined;
  try {
    const { positionals, values } = parseArgs({ args: [...args], allowPositionals: true, options: { reason: { type: "string" } } });
    if (positionals.length === 1) commit = positionals[0];
    reason = values.reason?.trim();
  } catch {
    // 知らない引数。下で使い方を出す
  }
  if (commit === undefined || !/^[0-9a-f]{7,40}$/.test(commit) || !reason) {
    err(`deploy-now: コミットと急ぐ理由が要る。${USAGE}`);
    return 2;
  }
  const installation = env["CHECK_INSTALLATION"];
  if (!installation || !env["AWS_REGION"]) {
    err("deploy-now: 環境変数 CHECK_INSTALLATION と AWS_REGION が要る（docs/operations/develop-with-nd-factory.md の「検証環境の AWS を確かめる」）");
    return 2;
  }
  try {
    const refused = refusal(aws, git, `${installation}-pipeline`, commit, out);
    if (refused !== undefined) {
      err(`deploy-now: 始めない: ${refused}`);
      return 1;
    }
    const { opened, why = "" } = invoke(aws, `${installation}-pipeline-gate`, reason);
    if (!opened) {
      err(`deploy-now: 始めない: ${REFUSED[why] ?? "まとめの関数が断った"}`);
      return 1;
    }
    out("まとめの入口を開けた。待っていた反映が始まる。次のまとめは、ここから数える");
    return 0;
  } catch (error) {
    err(`deploy-now: 始められない: ${error instanceof Unreadable ? error.message : "まとめの関数の応答を読めない"}`);
    return 1;
  }
}

// モジュールが直に起動されたときだけ動かす
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = mainDeployNow(process.argv.slice(2), process.env);
}
