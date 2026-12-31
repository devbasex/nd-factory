import type { DevelopmentConfirmationCard } from "@nd-factory/contracts/development/confirmation";
import type { DevelopmentRecord } from "@nd-factory/contracts/development/record";
import type { DocumentCheckContext } from "@nd-factory/core/development/document-check";
import { issueTitle } from "@nd-factory/core/development/onboarding-content";
import { type DevelopmentStep, isHandedOver } from "@nd-factory/core/development/next-step";
import { cardOf, checkHanded, type Handed, issueOf } from "./development-content.ts";
import { homeOf, machinesOf, sessionsOf } from "./development-destination.ts";
import { DevelopmentError, pullUrl } from "./development-github.ts";
import { createIssue, issueMark, withHandedIssue } from "./development-issue.ts";
import { mergeNdfPull, NDF_POLL_MS, NDF_WAIT_MS, type NdfPull, readNdfPull } from "./development-ndf.ts";
import { type Flow, saveRecord, type Seen } from "./development-observe.ts";
import { isOnboarding, issueNumber, madeUrls, replaceRecord } from "./development-records.ts";
import { readTree } from "./development-repository.ts";
import { startSession } from "./development-session.ts";

// 開発への移行の、段ごとにすること（docs/nd-factory/detail/development-start.md の「進め方」）。どの段を行うかは development-next.ts が選ぶ

/** 段の結果。advanced なら読み直して続け、ほかは出して止まる */
export type Outcome = "advanced" | DevelopmentConfirmationCard | { readonly by: DevelopmentStep["by"]; readonly state: string; readonly [detail: string]: unknown };

const REGISTERED_SECRET_NEXT = "登録済みのシークレットの値と同じ文字がある。値がふつうの語や数と同じなら、その行の文を書き換えるか、秘密でなければシークレットの登録から外してもらう。値は会話に書かない";

const quoted = (texts: readonly string[]): string => texts.map((text) => `\`${text}\``).join(" と ");

/** 渡した文書の実際の場所。見た目の見本は、フォルダ 1 つで指す */
const documentPaths = (handed: Handed, folder: string): string[] => [...new Set(handed.documents.map(({ path }) => (path.includes("/") ? `${path.split("/")[0]}/` : path)))].sort((a, b) => (a === "requirements.md" ? -1 : b === "requirements.md" ? 1 : a < b ? -1 : 1)).map((path) => `${folder}/${path}`);

/** プロジェクトのセッションの始めの依頼。決まった文に、文書のパスと Issue の番号だけを入れる。ほかの文は、本人が確かめた message だけ */
const firstMessageOf = (paths: readonly string[], issues: readonly number[], message: string | null): string =>
  [`${quoted(paths)} を読んでください。${quoted(issues.map((number) => `#${number}`))} を小さな Issue に分け、計画に入れて始めてください。`, ...(message === null ? [] : [message])].join("\n\n");

/** オンボーディングの始めの依頼。渡す文書は無い */
const onboardingMessageOf = (url: string): string =>
  `.ndf/ がまだ無ければ、先に NDF のセットアップをしてください。その後、Issue #${issueNumber(url)}（${url}）を小さな Issue に分け、計画に入れて始めてください。`;

export async function askConfirmation({ api, mission, asked: { folder } }: Flow, { record, records, handed, destination, repository }: Seen): Promise<Outcome> {
  const [{ projectId, themes }, sessions] = [await homeOf(api, mission.home), await sessionsOf(api)];
  const ours = sessions.filter(({ project_id }) => project_id === projectId);
  const theme = themes.find(({ theme_id }) => theme_id !== null && theme_id === record.theme);
  const own = ours.find(({ short_id }) => short_id !== null && short_id === mission.session);
  const folders = themes.map(({ path }) => path.split("/").slice(0, -1).join("/"));
  const context: DocumentCheckContext = {
    secrets: await mission.secrets(),
    home: mission.home,
    // 根と docs/ は、どのリポジトリにもある名前なので入れない
    homePaths: [`developments/${folder}`, ...folders.filter((path) => path !== "docs")],
    missionSessions: [...new Set([...ours.flatMap(({ short_id }) => (short_id === null ? [] : [short_id])), ...(mission.session === null ? [] : [mission.session])])],
    missionTitles: [theme?.name, own?.name].flatMap((title) => (title == null ? [] : [title])),
    projectRepositories: destination!.repositories,
  };
  const { blocked, findings } = checkHanded(handed, context);
  if (blocked.length > 0) return { by: "ai", state: "blocked", blocked, ...(blocked.some(({ kind }) => kind === "registered_secret") ? { next: REGISTERED_SECRET_NEXT } : {}) };
  const { id, name, visibility } = repository!;
  const { project, team } = destination!;
  return cardOf(handed, { project_id: projectId, repository: mission.home, commit: records.commit, folder }, { repository: { id, name }, visibility, project, team }, findings);
}

/** 状態が変わるまで、上限の時間まで待つ */
async function waitForNdf({ gh, api, clock, sleep }: Flow, seen: Seen, isStill: (ndf: NdfPull) => Promise<boolean>): Promise<boolean> {
  const started = clock.epochMs();
  const machineIds = (await machinesOf(api)).map(({ machine_id }) => machine_id);
  const repository = seen.repository!.name;
  while (clock.epochMs() - started < NDF_WAIT_MS) {
    await sleep(NDF_POLL_MS);
    const tree = await readTree(gh, repository);
    if (tree !== null && !(await isStill(await readNdfPull({ gh, api, machineIds, repository }, tree, seen.record.ndf_pull)))) return true;
  }
  return false;
}

export async function settleNdf(flow: Flow, seen: Seen, by: DevelopmentStep["by"]): Promise<Outcome> {
  const { gh } = flow;
  const ndf = seen.ndf!;
  const { name } = seen.repository!;
  if (ndf.state === "failed") return { by: "ai", state: "failed", reason: ndf.reason, next: "理由を利用者に伝える。.ndf/ が既定のブランチに入れば、次の実行で続きから進む" };
  if (ndf.state === "missing") {
    if (await waitForNdf(flow, seen, ({ state }) => Promise.resolve(state === "missing"))) return "advanced";
    return { by: "ai", state: "waiting", reason: `.ndf/ の Pull Request が、${NDF_WAIT_MS / 60_000} 分待ってもまだ出ていない。PC がつながっていて GitHub にログインしているかを確かめ、少し待ってから同じコマンドをもう一度実行する` };
  }
  if (ndf.state === "settled") return "advanced";
  const url = pullUrl(name, ndf.number);
  if (by === "person") return { by, state: "merge", url, reason: "コードのあるリポジトリなので、本人にマージするか閉じてもらう" };
  let merged = await mergeNdfPull(gh, name, ndf);
  if (merged === "waiting") {
    const isDone = await waitForNdf(flow, seen, async (latest) => {
      merged = latest.state === "open" ? await mergeNdfPull(gh, name, latest) : "merged";
      return merged === "waiting";
    });
    if (!isDone) return { by: "ai", state: "waiting", url, reason: "GitHub が、マージできるかをまだ調べている。少し待ってから同じコマンドをもう一度実行する" };
  }
  return typeof merged === "string" ? "advanced" : { by: "person", state: "merge", url, reason: merged.refused };
}

/** テーマの「渡したもの」に、作った Issue を足す。オンボーディングは、onboarding begin が作業場所の theme.md に足す */
export async function noteHanded({ api, mission, store, clock, out }: Flow, { theme, repository, issues }: DevelopmentRecord): Promise<void> {
  const { themes } = await homeOf(api, mission.home);
  const path = themes.find(({ theme_id }) => theme_id === theme)?.path;
  const date = clock.iso().slice(0, 10);
  const isNoted = path !== undefined && (await store.edit(path, (before) => madeUrls(issues).reduce((text, url) => withHandedIssue(text, url, date, `${repository!.name} の Issue`), before)));
  if (!isNoted) out({ note: "テーマの theme.md が ndf-home の既定のブランチに見つからないので、「渡したもの」に Issue の URL を足していない" });
}

export async function makeIssue(flow: Flow, { record, handed, repository }: Seen): Promise<Outcome> {
  const { gh, clock } = flow;
  const file = handed.issues.find((path) => !record.issues.some((issue) => issue.file === path && issue.url !== undefined))!;
  const numbers = new Map(record.issues.flatMap(({ file: made, url }) => (url === undefined ? [] : [[made, issueNumber(url)] as const])));
  const { title, body } = issueOf(handed, file, numbers);
  const documents = record.documents === undefined ? "" : `\n\n## 文書\n\n${documentPaths(handed, record.documents.folder).map((path) => `- \`${path}\``).join("\n")}`;
  const textOf = (key: string) => ({ title: issueTitle(title), text: `${body}${documents}\n\n${issueMark(key)}\n` });
  let current = record;
  const saveIssue = async (issue: { readonly key: string; readonly url?: string }): Promise<void> => {
    current = await saveRecord(flow, current, { issues: [...current.issues.filter((made) => made.file !== file), { file, ...issue }] });
  };
  const { key, ...result } = await createIssue(record.issues.find((issue) => issue.file === file), { repository: repository!.name, textOf }, gh, clock, saveIssue);
  if (result.state !== "created") return { by: "ai", ...result };
  await saveIssue({ key, url: result.url });
  return "advanced";
}

export async function beginSession({ store, session: access, clock, asked }: Flow, { record, handed, repository, destination, machineId }: Seen): Promise<Outcome> {
  let current = record;
  const saveSession = async (session: DevelopmentRecord["session"]): Promise<void> => {
    const { session: _before, ...rest } = current;
    const next = { ...rest, ...(session === undefined ? {} : { session }) };
    await replaceRecord(store, { folder: asked.folder, record: current }, next);
    current = next;
  };
  const started = isHandedOver(record) ? record.session! : null;
  if (started !== null && asked.machine !== undefined && asked.machine !== started.machine_id) throw new DevelopmentError("始まったセッションは、同じ PC でだけ始め直せる。ほかの PC へは、セッションの一覧から移してもらう");
  const urls = handed.issues.map((path) => record.issues.find(({ file }) => file === path)?.url ?? "");
  const firstMessage = (): string => (isOnboarding(record) ? onboardingMessageOf(urls[0]!) : firstMessageOf(documentPaths(handed, record.documents!.folder), urls.map(issueNumber), handed.message));
  const state = await startSession(record.session, {
    repository: repository?.name ?? record.repository!.name,
    // 始め直すときは送らない
    firstMessage: started === null ? firstMessage() : "",
    target: started ?? { project_id: destination!.project.project_id, machine_id: machineId! },
    retryWith: ({ machine_id }) => `${isOnboarding(record) ? "onboarding begin <ファイル>" : `development next ${asked.folder}`} --machine ${machine_id}`,
  }, { ...access, clock, save: saveSession });
  return { by: "ai", ...state };
}
