import { developmentNeeds } from "@nd-factory/core/development/needs";
import { type DevelopmentStep, nextDevelopmentStep } from "@nd-factory/core/development/next-step";
import { requirementsOf } from "./development-content.ts";
import { enableTeam, missingOf } from "./development-destination.ts";
import { enterDocuments } from "./development-documents.ts";
import { DevelopmentError, pullUrl } from "./development-github.ts";
import { type Asked, type Flow, type NextDeps, observe, saveRecord, type Seen, sessionNow } from "./development-observe.ts";
import { isOnboarding, madeUrls } from "./development-records.ts";
import { askConfirmation, beginSession, makeIssue, noteHanded, type Outcome, settleNdf } from "./development-steps.ts";

// 開発への移行を、人の操作を待つ所まで進める（docs/nd-factory/detail/development-start.md の「進め方」）。
// 1 つ進めるたびに、記録・GitHub・API の今の状態を読み直して次の段を決める。渡してよい印が外れていれば、次に外へ書く前に気づいて止まる

/** 段を進める回数の上限。規則が同じ段に戻り続けたら止める */
const STEPS_MAX = 30;

/** 渡すものを本人が確かめる所は要件の案のカードだけなので、確認のカードは出さない */
export const ONBOARDING_CONFIRM_NEXT = "要件の案のカードの「作り始める」を本人に押してもらい、届いた文を onboarding begin <ファイル> に渡す。会話の文だけでは作り始めない";

/** 文書のフォルダとブランチに使う短い名前（記録のフォルダから日付を除いたもの） */
const shortNameOf = (folder: string): string => folder.replace(/^\d{4}-\d{2}-\d{2}-/, "");

/** リポジトリを決めるか、作りかけのものを済ませるまで止まる */
function stopAtRepository({ asked: { folder } }: Flow, { record }: Seen, by: DevelopmentStep["by"]): Outcome {
  const name = record.repository?.name;
  if (by === "person") return { by, state: "missing", repository: name, reason: "GitHub で見つからない（消えたか、見る権限が無い）。作り直さずに止める" };
  const stopped = name === undefined ? { by, state: "undecided" } : { by, state: "pending", repository: name };
  if (isOnboarding(record)) return { ...stopped, next: "onboarding repository <ファイル> で、名前を選んでもらうか、作りかけのものを済ませてから、もう一度実行する" };
  return { ...stopped, next: name === undefined ? `名前を利用者に選んでもらい、development repository ${folder} <持ち主>/<名前> を実行する` : `development repository ${folder} ${name} を実行して、続きを済ませる` };
}

/** プロジェクトを利用者が作るか確かめるまで止まる */
function stopAtProject({ record, repository }: Seen, by: DevelopmentStep["by"]): Outcome {
  const { name } = repository!;
  if (record.project_id === undefined) return { by, state: "undecided", repository: name, next: "このリポジトリをメインにしたプロジェクトを作る案（nd-settings plan の project_create）を出し、利用者がカードでチームを選んで確定したら、同じコマンドをもう一度実行する" };
  return { by, state: "missing", repository: name, next: "記録したプロジェクトが見えないか、このリポジトリがメインでなくなっている。作り直さずに、利用者に確かめてもらう" };
}

/** 文書を入れる。Pull Request にしたものは、本人がマージするまで止まる */
async function putDocuments(flow: Flow, { record, repository, handed, closedDocuments }: Seen, by: DevelopmentStep["by"]): Promise<Outcome> {
  const { gh, asked: { folder } } = flow;
  const { name, default_branch: branch } = repository!;
  if (record.documents !== undefined && "pull" in record.documents) {
    const url = pullUrl(name, record.documents.pull);
    if (closedDocuments) return { by, state: "closed", url, reason: "文書の Pull Request がマージされずに閉じられた。開き直してマージしてもらうか、文書を直して確かめ直してもらう" };
    return { by, state: "merge", url, reason: "文書は、本人にマージしてもらう" };
  }
  const pullBranch = `nd-factory/development-${record.key}-${handed.digest.slice(0, 12)}`;
  await saveRecord(flow, record, { documents: await enterDocuments(gh, { repository: name, branch, name: shortNameOf(folder), pullBranch, key: record.key }, handed.documents) });
  return "advanced";
}

/** 1 つの段を行う */
async function act(flow: Flow, { step, by }: DevelopmentStep, seen: Seen): Promise<Outcome> {
  const { record, destination, machineId } = seen;
  switch (step) {
    case "repository":
      return stopAtRepository(flow, seen, by);
    case "project":
      return stopAtProject(seen, by);
    case "confirm":
      return isOnboarding(record) ? { by, state: "unconfirmed", next: ONBOARDING_CONFIRM_NEXT } : await askConfirmation(flow, seen);
    case "machine":
      await enableTeam(flow.api, machineId!, destination!.team.team_id);
      return "advanced";
    case "documents":
      return await putDocuments(flow, seen, by);
    case "ndf":
      return await settleNdf(flow, seen, by);
    case "issues":
      return await makeIssue(flow, seen);
    case "session":
      return await beginSession(flow, seen);
    case "done":
      return { by, ...(await sessionNow(flow, record)) };
  }
}

/** 止まった段を返す */
export async function advanceDevelopment(asked: Asked, deps: NextDeps): Promise<DevelopmentStep["step"]> {
  const flow: Flow = { ...deps, asked };
  const { api, out } = deps;
  let noted = 0;
  for (let steps = 0; steps < STEPS_MAX; steps += 1) {
    const seen = await observe(flow);
    // 後の段で止まっても、作った Issue は残す。前に足す前に止まっていれば、続きが足す
    const made = madeUrls(seen.record.issues).length;
    if (seen.record.theme !== null && !isOnboarding(seen.record) && made > noted) await noteHanded(flow, seen.record);
    noted = made;
    const step = nextDevelopmentStep(seen.record, seen.now);
    const outcome = await act(flow, step, seen);
    if (outcome === "advanced") continue;
    const missing = seen.destination === null ? null : await missingOf(api, developmentNeeds(requirementsOf(seen.handed)), seen.destination);
    // 確認のカードは、フロントが結果の最後の 1 行から描くので、足りないものは前の行に出す
    if ("card" in outcome) {
      out({ step: step.step, missing });
      out(outcome);
    } else out({ step: step.step, ...outcome, ...(missing === null ? {} : { missing }) });
    return step.step;
  }
  throw new DevelopmentError("同じ所を繰り返していて進めない。少し待ってから、同じコマンドをもう一度実行する");
}
