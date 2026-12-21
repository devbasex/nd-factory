// キューの行の失敗を、捌く者が人へ回した形にする（#1656）。「承認待ち・問い合わせ」とベルに失敗が出るのは、人へ回した印のあるものだけなので、
// 失敗の行を見る e2e は、API が添える印（session_queues.list の escalated）をこれで付ける

type Row = Record<string, unknown>;
type Item = { repo: string; name: string; result: string; reason: string | null };
type Run = { repo: string; issue: number; result: string; reason: string | null; continue_problem?: string | null };

/** 失敗した項目と止まった実行の結果。印は行に 30 件までなので、ほかには付けない */
const FAILED_ITEMS = new Set(["stuck", "repeated", "escalated"]);
const STOPPED_RUNS = new Set(["stopped", "lost"]);

/** 失敗した項目と、計画に載っていない止まった実行のすべてに、人へ回した印を付けた行 */
export function handedToHuman<R extends Row>(row: R, note: { why?: string; todo?: string } = {}): R {
  const queue = row["queue"] as { items: Item[]; runs: Run[] };
  const listed = new Set(queue.items.map((item) => `${item.repo}/${item.name}`));
  const facts = [
    ...queue.items.filter((item) => FAILED_ITEMS.has(item.result)).map(({ repo, name, reason }) => ({ repo, name, reason })),
    ...queue.runs.filter((run) => STOPPED_RUNS.has(run.result) && !listed.has(`${run.repo}/#${run.issue}`)).map((run) => ({ repo: run.repo, name: `#${run.issue}`, reason: run.continue_problem ?? run.reason })),
  ];
  const at = new Date().toISOString();
  return { ...row, escalated: facts.map((fact) => ({ ...fact, why: note.why ?? "人の判断が要る", todo: note.todo ?? "続きから実行するか、一覧から削除する", at })) };
}
