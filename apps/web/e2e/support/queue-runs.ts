import { execFile } from "node:child_process";
import { promisify } from "node:util";

// セッションのコンテナの中の記録から、nd ランタイムが送る実行の行を作る。読み方は本物を子プロセスで動かし、docker exec だけを偽物にする。
// apps/* どうしは import しないので、パスで渡す（browser-relay.ts と同じ）

type Row = Record<string, unknown>;
const SOURCE = JSON.stringify(new URL("../../../nd-runtime/src/session-queues.ts", import.meta.url).href);
const READ = `
import { newIssueFacts, readSessionQueue } from ${SOURCE};
const { marks, listed } = JSON.parse(process.argv[1]);
const reply = (command) => {
  if (command.some((part) => part.includes("runs-interrupted"))) return [{ main: "/work/web" }, ...marks];
  if (command.includes("supervisor")) return [{ items: [], metrics: { status_version: 1, state: null, repos: [] } }];
  return command.includes("--status") ? [{ items: listed }] : [];
};
const docker = async (args) => ({ code: 0, stdout: reply(args).map((line) => JSON.stringify(line)).join("\\n"), stderr: "" });
const queue = await readSessionQueue(docker, "nd-ses_a", Date.now(), newIssueFacts(), (text) => text, () => undefined);
console.log(JSON.stringify(queue.runs));
`;

/** marks は停止と再開の手順が残した記録（runs-interrupted）の行、listed は `ndf run --status` の一覧 */
export async function readQueueRuns(given: { marks: readonly Row[]; listed: readonly Row[] }): Promise<Row[]> {
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", READ, JSON.stringify(given)]);
  return JSON.parse(stdout) as Row[];
}
