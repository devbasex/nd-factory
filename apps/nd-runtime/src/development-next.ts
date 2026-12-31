import type { ConfirmedDestination, DevelopmentConfirmationCard } from "@nd-factory/contracts/development/confirmation";
import type { DevelopmentRecord } from "@nd-factory/contracts/development/record";
import type { Clock } from "@nd-factory/core/clock";
import type { DocumentCheckContext } from "@nd-factory/core/development/document-check";
import { developmentNeeds } from "@nd-factory/core/development/needs";
import { issueTitle } from "@nd-factory/core/development/onboarding-content";
import { type DevelopmentNow, type DevelopmentStep, isHandedOver, nextDevelopmentStep } from "@nd-factory/core/development/next-step";
import type { CommandRunner } from "./command.ts";
import type { Api } from "./development-api.ts";
import { cardOf, checkHanded, type Handed, handedOf, issueOf, requirementsOf } from "./development-content.ts";
import { type Destination, destinationOf, enableTeam, homeOf, type MachineId, machinesOf, missingOf, projectsWithMain, sessionsOf, usableConfirmationsOf } from "./development-destination.ts";
import { enterDocuments, enteredState, ownPaths } from "./development-documents.ts";
import { DevelopmentError, pullUrl } from "./development-github.ts";
import { createIssue, issueMark, withHandedIssue } from "./development-issue.ts";
import { mergeNdfPull, NDF_POLL_MS, NDF_WAIT_MS, type NdfPull, readNdfPull } from "./development-ndf.ts";
import { type FiledRecord, type Records, type RecordStore, replaceRecord } from "./development-records.ts";
import { contentsIn, findRepository, type FoundRepository, readTree, type RepositoryTree } from "./development-repository.ts";
import { startSession } from "./development-session.ts";

// 開発への移行を、人の操作を待つ所まで進める（docs/nd-factory/detail/development-start.md の「進め方」）。
// 1 つ進めるたびに、記録・GitHub・API の今の状態を読み直して次の段を決める。渡してよい印が外れていれば、次に外へ書く前に気づいて止まる

/** 段を進める回数の上限。規則が同じ段に戻り続けたら止める */
const STEPS_MAX = 30;

/** ミッションのセッションのコンテナから読むもの */
type Mission = {
  /** ndf-home のリポジトリ */
  readonly home: string;
  /** このセッションの番号（S12 の 12）。分からなければ null */
  readonly session: number | null;
  /** 登録済みのシークレットの値。読めなければ投げる */
  readonly secrets: () => Promise<readonly string[]>;
};
type Asked = {
  readonly folder: string;
  /** 同じリポジトリをメインに持つプロジェクトが複数あるときに選んだもの */
  readonly project: ConfirmedDestination["project_id"] | undefined;
  /** セッションを始める PC。無ければ、ミッションのセッションの動いている PC */
  readonly machine: MachineId | undefined;
};
export type NextDeps = {
  readonly gh: CommandRunner;
  readonly api: Api;
  /** セッションを始める部品が API を呼ぶのに使う */
  readonly session: { readonly secrets: string; readonly doFetch: typeof fetch };
  readonly store: RecordStore;
  readonly clock: Clock;
  readonly mission: Mission;
  readonly sleep: (ms: number) => Promise<void>;
  readonly out: (value: object) => void;
};

/** 1 回の読み直しで分かったこと。先の段が済んでいなければ、後の段のものは読まずに null のまま */
type Seen = {
  readonly record: DevelopmentRecord;
  readonly records: Records;
  readonly now: DevelopmentNow;
  readonly repository: FoundRepository | null;
  readonly tree: RepositoryTree | null;
  readonly handed: Handed;
  readonly destination: Destination | null;
  readonly machineId: MachineId | null;
  readonly closedDocuments: boolean;
  readonly ndf: NdfPull | null;
};
/** 段の結果。advanced なら読み直して続け、ほかは出して止まる */
type Outcome = "advanced" | DevelopmentConfirmationCard | { readonly by: DevelopmentStep["by"]; readonly state: string; readonly [detail: string]: unknown };

const NOT_REACHED: DevelopmentNow = { repository: "missing", project: "missing", confirmed: false, machine_ready: false, documents: "missing", ndf: "missing", issue_files: [], session_failed: false };
const REGISTERED_SECRET_NEXT = "登録済みのシークレットの値と同じ文字がある。値がふつうの語や数と同じなら、その行の文を書き換えるか、秘密でなければシークレットの登録から外してもらう。値は会話に書かない";

/** 渡すものを本人が確かめる所は要件の案のカードだけなので、確認のカードは出さない */
export const ONBOARDING_CONFIRM_NEXT = "要件の案のカードの「作り始める」を本人に押してもらい、届いた文を onboarding begin <ファイル> に渡す。会話の文だけでは作り始めない";
export const issueNumber = (url: string): number => Number(url.split("/").at(-1));
/** 作ったことを確かめた Issue の URL */
export const madeUrls = (issues: DevelopmentRecord["issues"]): string[] => issues.flatMap(({ url }) => (url === undefined ? [] : [url]));
const quoted = (texts: readonly string[]): string => texts.map((text) => `\`${text}\``).join(" と ");

/** 渡した文書の実際の場所。見た目の見本は、フォルダ 1 つで指す */
const documentPaths = (handed: Handed, folder: string): string[] => [...new Set(handed.documents.map(({ path }) => (path.includes("/") ? `${path.split("/")[0]}/` : path)))].sort((a, b) => (a === "requirements.md" ? -1 : b === "requirements.md" ? 1 : a < b ? -1 : 1)).map((path) => `${folder}/${path}`);

/** プロジェクトのセッションの始めの依頼。決まった文に、文書のパスと Issue の番号だけを入れる。ほかの文は、本人が確かめた message だけ */
const firstMessageOf = (paths: readonly string[], issues: readonly number[], message: string | null): string =>
  [`${quoted(paths)} を読んでください。${quoted(issues.map((number) => `#${number}`))} を小さな Issue に分け、計画に入れて始めてください。`, ...(message === null ? [] : [message])].join("\n\n");

/** オンボーディングの始めの依頼。渡す文書は無い */
const onboardingMessageOf = (url: string): string =>
  `.ndf/ がまだ無ければ、先に NDF のセットアップをしてください。その後、Issue #${issueNumber(url)}（${url}）を小さな Issue に分け、計画に入れて始めてください。`;

export const isOnboarding = ({ from }: DevelopmentRecord): boolean => from === "onboarding";
/** 印の仕組みができる前に「作り始める」を押し、Issue までできていたオンボーディング。中身はもう渡っているので、もう一度は聞かない */
export const isHandedBefore = (record: DevelopmentRecord): boolean => isOnboarding(record) && record.confirmed === undefined && record.issues.some(({ url }) => url !== undefined);

/** 止まった段を返す */
export async function advanceDevelopment(asked: Asked, deps: NextDeps): Promise<DevelopmentStep["step"]> {
  const { gh, api, store, clock, mission, sleep, out } = deps;
  const { folder } = asked;
  /** 文書のフォルダとブランチに使う短い名前（記録のフォルダから日付を除いたもの） */
  const shortName = folder.replace(/^\d{4}-\d{2}-\d{2}-/, "");

  const save = async ({ record }: Pick<Seen, "record">, change: Partial<DevelopmentRecord>): Promise<DevelopmentRecord> => {
    const before: FiledRecord = { folder, record };
    const next = { ...record, ...change };
    await replaceRecord(store, before, next);
    return next;
  };

  /** ミッションのセッションの動いている PC。指定があればそれ */
  const machineOf = async (record: DevelopmentRecord): Promise<MachineId> => {
    const chosen = asked.machine ?? record.session?.machine_id ?? (await sessionsOf(api)).find(({ short_id }) => mission.session !== null && short_id === mission.session)?.machine_id;
    if (chosen === undefined) throw new DevelopmentError("セッションを始める PC が分からない。--machine <PC の ID> を付けて、もう一度実行する");
    return chosen;
  };

  /** 記録のフォルダの、今の中身と渡す先に付いた印。変わっていれば記録を替え、無ければ null */
  const confirmedRecord = async (record: DevelopmentRecord, records: Records, handed: Handed, destination: Destination, repository: FoundRepository): Promise<DevelopmentRecord | null> => {
    if (isHandedBefore(record)) return record;
    const ids = await usableConfirmationsOf(api, record, handed, destination, repository);
    const { confirmed } = record;
    if (confirmed !== undefined && ids.includes(confirmed.confirmation_id)) return record;
    const [confirmation_id] = ids;
    if (confirmation_id === undefined) return null;
    const next = { commit: records.commit, confirmation_id };
    if (confirmed === undefined) return await save({ record }, { confirmed: next });
    // 中身が前に確かめた版と違えば、入れた文書も新しい版で入れ直す
    const before = await store.at(confirmed.commit).files(folder).then((files) => handedOf(files).digest, () => null);
    if (before === handed.digest) return await save({ record }, { confirmed: next });
    if (record.documents !== undefined && "pull" in record.documents) out({ note: `文書を新しい版で入れ直す。前の版の Pull Request #${record.documents.pull} がまだ開いていれば、マージせずに閉じてもらう` });
    const { documents: _before, ...rest } = record;
    await replaceRecord(store, { folder, record }, { ...rest, confirmed: next });
    return { ...rest, confirmed: next };
  };

  const observe = async (): Promise<Seen> => {
    const records = await store.latest();
    let record = await records.read(folder);
    if (record === null) throw new DevelopmentError(`${folder} の移行の記録が ndf-home に無い。先に development start で作る`);
    const handed = handedOf(await records.files(folder));
    let seen: Seen = { record, records, now: { ...NOT_REACHED, issue_files: handed.issues }, repository: null, tree: null, handed, destination: null, machineId: null, closedDocuments: false, ndf: null };
    const learn = (more: Omit<Partial<Seen>, "now">, now: Partial<DevelopmentNow> = {}): Seen => (seen = { ...seen, ...more, now: { ...seen.now, ...now } });

    if (isHandedOver(record)) return learn({}, { session_failed: (await sessionNow(record)).state === "failed" });
    if (record.repository?.id === undefined) return seen;
    const repository = await findRepository(gh, `repositories/${record.repository.id}`);
    if (repository === null) return seen;
    const tree = await readTree(gh, repository.name);
    const own = tree === null || record.documents === undefined ? undefined : ownPaths(tree, record.documents.folder, handed.documents);
    learn({ repository, tree }, { repository: contentsIn(tree, own) });
    if (tree === null) return seen;

    if (record.project_id === undefined) {
      const found = (await projectsWithMain(api, repository.name)).filter(({ project_id }) => asked.project === undefined || project_id === asked.project);
      if (found.length > 1) throw new DevelopmentError(`${repository.name} をメインに持つプロジェクトが複数ある（${found.map(({ project_id, name }) => `${name}: ${project_id}`).join("、")}）。本人に選んでもらい、--project <プロジェクトの ID> を付けて、もう一度実行する`);
      const [project] = found;
      if (project === undefined) return seen;
      record = await save({ record }, { project_id: project.project_id });
      learn({ record });
    }
    const destination = await destinationOf(api, record.project_id!, repository.name);
    if (destination === null) return seen;
    learn({ destination }, { project: "ready" });

    const confirmed = await confirmedRecord(record, records, handed, destination, repository);
    if (confirmed === null) return seen;
    record = confirmed;
    learn({ record }, { confirmed: true });

    const machineId = await machineOf(record);
    const machines = await machinesOf(api);
    const machine = machines.find(({ machine_id }) => machine_id === machineId);
    if (machine === undefined) throw new DevelopmentError(`${machineId} の PC が無い。--machine <PC の ID> で、今ある PC を選ぶ`);
    learn({ machineId }, { machine_ready: machine.enabled_team_ids?.includes(destination.team.team_id) ?? true });
    if (!seen.now.machine_ready) return seen;

    // オンボーディングには、渡す文書が無い
    if (isOnboarding(record)) learn({}, { documents: "settled" });
    else {
      if (record.documents === undefined) return seen;
      const documents = await enteredState(gh, repository.name, record.documents);
      learn({ closedDocuments: documents === "closed" }, { documents: documents === "settled" ? "settled" : "open" });
      if (documents !== "settled") return seen;
    }

    const ndf = await readNdfPull({ gh, api, machineIds: machines.map(({ machine_id }) => machine_id), repository: repository.name }, tree, record.ndf_pull);
    if ("number" in ndf && ndf.number !== undefined && record.ndf_pull === undefined) record = await save({ record }, { ndf_pull: ndf.number });
    return learn({ record, ndf }, { ndf: ndf.state === "failed" ? "missing" : ndf.state });
  };

  const sessionNow = async (record: DevelopmentRecord) => await startSession(record.session, { repository: record.repository?.name ?? "", firstMessage: "", target: null, retryWith: () => "" }, { ...deps.session, clock, save: async () => undefined });

  // ---- 段ごとにすること ----

  const askConfirmation = async ({ record, records, handed, destination, repository }: Seen): Promise<Outcome> => {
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
  };

  /** 状態が変わるまで、上限の時間まで待つ */
  const waitForNdf = async (seen: Seen, isStill: (ndf: NdfPull) => Promise<boolean>): Promise<boolean> => {
    const started = clock.epochMs();
    const machineIds = (await machinesOf(api)).map(({ machine_id }) => machine_id);
    const repository = seen.repository!.name;
    while (clock.epochMs() - started < NDF_WAIT_MS) {
      await sleep(NDF_POLL_MS);
      const tree = await readTree(gh, repository);
      if (tree !== null && !(await isStill(await readNdfPull({ gh, api, machineIds, repository }, tree, seen.record.ndf_pull)))) return true;
    }
    return false;
  };

  const settleNdf = async (seen: Seen, by: DevelopmentStep["by"]): Promise<Outcome> => {
    const ndf = seen.ndf!;
    const { name } = seen.repository!;
    if (ndf.state === "failed") return { by: "ai", state: "failed", reason: ndf.reason, next: "理由を利用者に伝える。.ndf/ が既定のブランチに入れば、次の実行で続きから進む" };
    if (ndf.state === "missing") {
      if (await waitForNdf(seen, ({ state }) => Promise.resolve(state === "missing"))) return "advanced";
      return { by: "ai", state: "waiting", reason: `.ndf/ の Pull Request が、${NDF_WAIT_MS / 60_000} 分待ってもまだ出ていない。PC がつながっていて GitHub にログインしているかを確かめ、少し待ってから同じコマンドをもう一度実行する` };
    }
    if (ndf.state === "settled") return "advanced";
    const url = pullUrl(name, ndf.number);
    if (by === "person") return { by, state: "merge", url, reason: "コードのあるリポジトリなので、本人にマージするか閉じてもらう" };
    let merged = await mergeNdfPull(gh, name, ndf);
    if (merged === "waiting") {
      const isDone = await waitForNdf(seen, async (latest) => {
        merged = latest.state === "open" ? await mergeNdfPull(gh, name, latest) : "merged";
        return merged === "waiting";
      });
      if (!isDone) return { by: "ai", state: "waiting", url, reason: "GitHub が、マージできるかをまだ調べている。少し待ってから同じコマンドをもう一度実行する" };
    }
    return typeof merged === "string" ? "advanced" : { by: "person", state: "merge", url, reason: merged.refused };
  };

  /** テーマの「渡したもの」に、作った Issue を足す。オンボーディングは、onboarding begin が作業場所の theme.md に足す */
  const noteHanded = async ({ theme, repository, issues }: DevelopmentRecord): Promise<void> => {
    const { themes } = await homeOf(api, mission.home);
    const path = themes.find(({ theme_id }) => theme_id === theme)?.path;
    const date = clock.iso().slice(0, 10);
    const isNoted = path !== undefined && (await store.edit(path, (before) => madeUrls(issues).reduce((text, url) => withHandedIssue(text, url, date, `${repository!.name} の Issue`), before)));
    if (!isNoted) out({ note: "テーマの theme.md が ndf-home の既定のブランチに見つからないので、「渡したもの」に Issue の URL を足していない" });
  };

  const makeIssue = async ({ record, handed, repository }: Seen): Promise<Outcome> => {
    const file = handed.issues.find((path) => !record.issues.some((issue) => issue.file === path && issue.url !== undefined))!;
    const numbers = new Map(record.issues.flatMap(({ file: made, url }) => (url === undefined ? [] : [[made, issueNumber(url)] as const])));
    const { title, body } = issueOf(handed, file, numbers);
    const documents = record.documents === undefined ? "" : `\n\n## 文書\n\n${documentPaths(handed, record.documents.folder).map((path) => `- \`${path}\``).join("\n")}`;
    const textOf = (key: string) => ({ title: issueTitle(title), text: `${body}${documents}\n\n${issueMark(key)}\n` });
    let current = record;
    const saveIssue = async (issue: { readonly key: string; readonly url?: string }): Promise<void> => {
      current = await save({ record: current }, { issues: [...current.issues.filter((made) => made.file !== file), { file, ...issue }] });
    };
    const { key, ...result } = await createIssue(record.issues.find((issue) => issue.file === file), { repository: repository!.name, textOf }, gh, clock, saveIssue);
    if (result.state !== "created") return { by: "ai", ...result };
    await saveIssue({ key, url: result.url });
    return "advanced";
  };

  const beginSession = async ({ record, handed, repository, destination, machineId }: Seen): Promise<Outcome> => {
    let current = record;
    const saveSession = async (session: DevelopmentRecord["session"]): Promise<void> => {
      const { session: _before, ...rest } = current;
      const next = { ...rest, ...(session === undefined ? {} : { session }) };
      await replaceRecord(store, { folder, record: current }, next);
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
      retryWith: ({ machine_id }) => `${isOnboarding(record) ? "onboarding begin <ファイル>" : `development next ${folder}`} --machine ${machine_id}`,
    }, { ...deps.session, clock, save: saveSession });
    return { by: "ai", ...state };
  };

  const act = async ({ step, by }: DevelopmentStep, seen: Seen): Promise<Outcome> => {
    const { record, repository, destination, machineId, handed } = seen;
    switch (step) {
      case "repository":
        if (by === "person") return { by, state: "missing", repository: record.repository?.name, reason: "GitHub で見つからない（消えたか、見る権限が無い）。作り直さずに止める" };
        if (isOnboarding(record)) return { by, state: record.repository === undefined ? "undecided" : "pending", ...(record.repository === undefined ? {} : { repository: record.repository.name }), next: "onboarding repository <ファイル> で、名前を選んでもらうか、作りかけのものを済ませてから、もう一度実行する" };
        return record.repository === undefined
          ? { by, state: "undecided", next: `名前を利用者に選んでもらい、development repository ${folder} <持ち主>/<名前> を実行する` }
          : { by, state: "pending", repository: record.repository.name, next: `development repository ${folder} ${record.repository.name} を実行して、続きを済ませる` };
      case "project":
        return {
          by,
          state: record.project_id === undefined ? "undecided" : "missing",
          repository: repository!.name,
          next: record.project_id === undefined ? "このリポジトリをメインにしたプロジェクトを作る案（nd-settings plan の project_create）を出し、利用者がカードでチームを選んで確定したら、同じコマンドをもう一度実行する" : "記録したプロジェクトが見えないか、このリポジトリがメインでなくなっている。作り直さずに、利用者に確かめてもらう",
        };
      case "confirm":
        return isOnboarding(record) ? { by, state: "unconfirmed", next: ONBOARDING_CONFIRM_NEXT } : await askConfirmation(seen);
      case "machine":
        await enableTeam(api, machineId!, destination!.team.team_id);
        return "advanced";
      case "documents": {
        if (record.documents !== undefined && "pull" in record.documents) {
          return { by, state: seen.closedDocuments ? "closed" : "merge", url: pullUrl(repository!.name, record.documents.pull), reason: seen.closedDocuments ? "文書の Pull Request がマージされずに閉じられた。開き直してマージしてもらうか、文書を直して確かめ直してもらう" : "文書は、本人にマージしてもらう" };
        }
        const pullBranch = `nd-factory/development-${record.key}-${handed.digest.slice(0, 12)}`;
        await save({ record }, { documents: await enterDocuments(gh, { repository: repository!.name, branch: repository!.default_branch, name: shortName, pullBranch, key: record.key }, handed.documents) });
        return "advanced";
      }
      case "ndf":
        return await settleNdf(seen, by);
      case "issues":
        return await makeIssue(seen);
      case "session":
        return await beginSession(seen);
      case "done":
        return { by, ...(await sessionNow(record)) };
    }
  };

  let noted = 0;
  for (let steps = 0; steps < STEPS_MAX; steps += 1) {
    const seen = await observe();
    // 後の段で止まっても、作った Issue は残す。前に足す前に止まっていれば、続きが足す
    const made = madeUrls(seen.record.issues).length;
    if (seen.record.theme !== null && !isOnboarding(seen.record) && made > noted) await noteHanded(seen.record);
    noted = made;
    const step = nextDevelopmentStep(seen.record, seen.now);
    const outcome = await act(step, seen);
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
