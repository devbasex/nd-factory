/**
 * 反映の失敗の知らせ（#2838。設計は docs/nd-factory/detail/pipeline.md の「反映の失敗の知らせ」）。
 *
 *     npm run --silent deploy-notice
 *
 * オーガナイザーが、確認のロールで検証環境の反映の結果を 1 回読む。失敗したコミットと段と、その反映にまとめて入ったマージを 1 回だけ出し、
 * 成功に戻ったら済んだことを出す。まとめて待っている反映と、始まらない・開かない反映は、続いている間は打つたびに出す（docs/nd-factory/deploy-batching.md）。
 * 出力は Issue にも写されうるので、コミット・段の名前・マージの番号と題のほかは出さない。AWS の応答と失敗の文には、アカウントと資源の ID が入る。
 * マージは手元の Git の履歴から読む。git fetch は打たない。
 * 終了コード: 0 読めた・1 読めないか、知らせた記録を書けない・2 環境変数が無い
 */

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEPLOY_INTERVAL_MINUTES } from "@nd-factory/contracts/deploy-batching";
import { z } from "zod";
import { mergesBetween } from "./deploy-merges.ts";
import { actionsOf, type CommandRun, type Execution, executionsOf, type Gate, gateOf, runAws, runGit, Unreadable } from "./deploy-pipeline.ts";

/** 知らせた失敗の記録。成功に戻るまで残す */
const STATE_FILE = fileURLToPath(new URL("../../../.ndf/deploy-notice.json", import.meta.url));
const UNKNOWN = "不明";
const MINUTE_MS = 60_000;
/** まとめの入口が開く時刻と、反映の要るマージから、この長さが過ぎても反映が始まらなければ知らせる */
const LATE_MS = 15 * MINUTE_MS;
/** 反映の起点のブランチ。手元にある最後に取ったものを見る */
const MAIN = "origin/main";

/** `stages` は、今の続いた失敗のうち、もう知らせた段 */
const stateFile = z.object({ stages: z.array(z.string()).min(1) });

/** 知らせた段。記録が無いか壊れていれば、まだ知らせていないとみなす */
function notifiedStages(file: string): string[] {
  try {
    return stateFile.parse(JSON.parse(readFileSync(file, "utf8"))).stages;
  } catch {
    return [];
  }
}

/** 失敗した反映にまとめて入ったマージの行。範囲は、最後に成功した反映の次から、失敗したコミットまで */
function mergeLines(executions: readonly Execution[], failed: string | undefined, git: CommandRun): string[] {
  const succeeded = executions.find(({ status }) => status === "Succeeded")?.commit;
  if (succeeded === undefined || failed === undefined) return ["まとめて入ったマージの一覧は出せない（読んだ実行の中に、成功した反映か、失敗したコミットが無い）"];
  const merges = mergesBetween(git, succeeded, failed);
  if (merges === undefined) return ["まとめて入ったマージの一覧は出せない（コミットが手元に無い）。git fetch origin を打つ"];
  return [
    `この反映にまとめて入ったマージ（最後に成功したコミット ${succeeded} の次から）:`,
    ...merges.map(({ title, needed }) => `- ${title}（${needed ? "反映の要るマージ" : "反映の要らないマージ"}）`),
    "原因のマージの見分け方は docs/operations/pipeline-approval.md の「どのマージが原因かを見分ける」",
  ];
}

/** まとめの入口で待っている反映の行 */
function waitingLines(gate: Gate, aws: CommandRun, pipeline: string, now: number): string[] {
  if (gate.waiting === undefined || gate.closed === null) return [];
  if (gate.closed === "held") return ["反映が待っているが、まとめの入口を人が止めている。止めた人が開けるまで始まらない"];
  const starts = (gate.latest === undefined ? [] : actionsOf(aws, pipeline, gate.latest))
    .filter(({ stageName, startTime }) => stageName === gate.stage && startTime !== undefined)
    // aws の設定によって、時刻は ISO 8601 の文字列か、秒の数で返る
    .map(({ startTime }) => (typeof startTime === "number" ? startTime * 1000 : Date.parse(startTime!)));
  const opensAt = starts.length === 0 ? now : Math.min(...starts) + DEPLOY_INTERVAL_MINUTES * MINUTE_MS;
  if (now - opensAt >= LATE_MS) return ["待っている反映があるのに、まとめの入口が開かない。まとめの関数が止まっている。急ぎの反映（docs/operations/pipeline-approval.md）で開け、関数のログを見る"];
  return [`まとめて待っている反映がある。次に始まる時刻: ${new Date(opensAt).toISOString().slice(0, 16).replace("T", " ")} UTC ごろ`];
}

/** 反映の要るマージなのに、それを含む実行が始まっていないときの行。実行は push の順に始まるので、最も新しい実行のコミットの後だけを見る */
function notStartedLines(executions: readonly Execution[], git: CommandRun, now: number): string[] {
  const newest = executions.find(({ commit }) => commit !== undefined)?.commit;
  if (newest === undefined) return [];
  const merges = mergesBetween(git, newest, MAIN);
  if (merges === undefined) return ["反映の始まっていないマージがあるかは分からない（最も新しい実行のコミットが手元に無い）。git fetch origin を打つ"];
  const late = merges.filter(({ needed, at }) => needed && now - at >= LATE_MS);
  return late.length === 0 ? [] : ["反映の要るマージから 15 分たっても、反映の実行が始まっていない:", ...late.map(({ title }) => `- ${title}`)];
}

function linesOf(pipeline: string, file: string, { aws, git, now }: { aws: CommandRun; git: CommandRun; now: number }): { lines: string[]; record: () => void } {
  const executions = executionsOf(aws, pipeline);
  const gate = gateOf(aws, pipeline);
  const notified = notifiedStages(file);
  // 新しい順。置き換えられた（Superseded）・止めた・動いている実行は、失敗にも成功にも数えない
  const latest = executions.find(({ status }) => status === "Failed" || status === "Succeeded");
  // まとめの入口で待っている実行も InProgress なので、途中の実行に数えない
  const running = executions.some(({ id, status }) => status === "InProgress" && !(id === gate.waiting && gate.closed !== null));
  const ongoing = [
    ...(running ? ["反映の途中の実行がある。終わった後に、もう一度打つ"] : []),
    ...waitingLines(gate, aws, pipeline, now),
    ...notStartedLines(executions, git, now),
  ];
  const quiet = { lines: ["新しい知らせは無い", ...ongoing], record: () => {} };
  if (latest === undefined) return quiet;

  const commit = latest.commit ?? UNKNOWN;
  if (latest.status === "Succeeded") {
    if (notified.length === 0) return quiet;
    return { lines: [`検証環境への反映が成功に戻った。前に知らせた失敗は済んだ。コミット: ${commit}`, ...ongoing], record: () => rmSync(file, { force: true }) };
  }

  const stageName = actionsOf(aws, pipeline, latest.id).find(({ status }) => status === "Failed")?.stageName ?? "";
  const stage = /^[A-Za-z]+$/.test(stageName) ? stageName : UNKNOWN;
  if (notified.includes(stage)) return quiet;
  return {
    lines: [`検証環境への反映が失敗した。コミット: ${commit}、止まった段: ${stage}`, ...mergeLines(executions, latest.commit, git), "同じ段の失敗は、成功に戻るまで知らせ直さない", ...ongoing],
    record: () => writeFileSync(file, `${JSON.stringify({ stages: [...notified, stage] })}\n`),
  };
}

export function mainDeployNotice(
  env: Readonly<Record<string, string | undefined>>,
  deps: { file?: string; aws?: CommandRun; git?: CommandRun; now?: number; out?: (line: string) => void; err?: (line: string) => void } = {},
): 0 | 1 | 2 {
  const { file = STATE_FILE, aws = runAws, git = runGit, now = Date.now(), out = (line) => console.log(line), err = (line) => console.error(line) } = deps;
  const installation = env["CHECK_INSTALLATION"];
  if (!installation || !env["AWS_REGION"]) {
    err("deploy-notice: 環境変数 CHECK_INSTALLATION と AWS_REGION が要る（docs/operations/develop-with-nd-factory.md の「検証環境の AWS を確かめる」）");
    return 2;
  }
  try {
    const { lines, record } = linesOf(`${installation}-pipeline`, file, { aws, git, now });
    // 記録に失敗しても知らせを失わないよう、出してから記録する
    for (const line of lines) out(line);
    record();
    return 0;
  } catch (error) {
    err(error instanceof Unreadable ? `deploy-notice: 反映の結果を読めない: ${error.message}` : "deploy-notice: 知らせた記録（.ndf/deploy-notice.json）を書けない。次も同じ知らせが出る");
    return 1;
  }
}

// モジュールが直に起動されたときだけ動かす
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = mainDeployNotice(process.env);
}
