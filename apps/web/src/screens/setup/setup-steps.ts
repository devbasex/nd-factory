import type { ListRow } from "../../app/operations.ts";
import type { NdfAuths } from "../me-ndf-auths.tsx";
import { machineNeedsAction } from "../settings/attention.ts";

// サインイン直後のセットアップ（R18。web-settings.md の「サインイン直後のセットアップ」）の 6 つのステップを、今の状態から決める。
// 保存した印は使わない。途中で閉じても、別の端末で進めても、開き直すと今の状態から続きが出る。
// ただし ndf-home を作成（home）は、作ったかをサーバーが知らない（GitHub App を入れる前）ので、この端末で「GitHub で作る」か「あとで作る」を押したかで決める

type MachineRow = ListRow<"machines.list">;
type TeamRow = Pick<ListRow<"teams.list">, "team_id" | "name" | "my_role">;
type InstallationRow = Pick<ListRow<"github_installations.list">, "team_id" | "state">;

/**
 * ステップ。最初の 1 人は team・home・github・machine・auth・session、招待された人は join・machine・auth・session。
 * ビギナーモードは home と join の代わりに account（GitHub のアカウント）と repository（最初のリポジトリ）を持つ（beginner-mode.md の「セットアップ」）
 */
export type SetupStepId = "team" | "join" | "home" | "account" | "repository" | "github" | "machine" | "auth" | "session";

/** 始まりの選択。existing は今あるリポジトリを任せる、new は新しく作る */
export type StartKind = "existing" | "new";

/** done は済んだ、open は今進められる、blocked は前のステップを待つ（blockedBy が待つステップ） */
export type SetupStep = { id: SetupStepId; state: "done" | "open" | "blocked"; blockedBy?: SetupStepId };

export type SetupFacts = {
  // 席のあるチーム。読めていなければ null
  teams: readonly TeamRow[] | null;
  // 持ち主のチームに結んだ GitHub App の導入。読めていなければ null
  installations: readonly InstallationRow[] | null;
  // 自分のマシン。読めていなければ null
  machines: readonly MachineRow[] | null;
  // マシンごとの NDF の認証。読めていないマシンは無い
  auths: ReadonlyMap<string, NdfAuths>;
  // 自分のセッション（会話とセッションのコンテナ）の数。読めていなければ null
  sessions: number | null;
  // この端末で ndf-home の「GitHub で作る」か「あとで作る」を押したか
  homePassed: boolean;
  // この端末で、最初のリポジトリの「作成した」を押したか
  repositoryPassed: boolean;
  // ビギナーモードの印。通常モードなら null。account は GitHub でサインインしたか「持っている」を押したか
  beginner: { account: boolean } | null;
  // 始まりの選択で選んだもの。選んでいなければ null
  start: StartKind | null;
};

export type SetupProgress = {
  // first は最初の 1 人、invited は招待されてチームに加わった人
  path: "first" | "invited";
  // ビギナーモードのステップか。1 つずつ開く
  beginner: boolean;
  steps: readonly SetupStep[];
  // 済んでいないステップの数
  remaining: number;
  // 参加したチームの名前（招待された人に見せる）。自分で始める道を選んだ後も持つ
  joined: readonly string[];
};

const REQUIRED_AUTHS = ["github", "claude"] as const;

// 道順とモードごとのステップの並び
const STEP_IDS: Record<SetupProgress["path"], Record<"standard" | "beginner", readonly SetupStepId[]>> = {
  first: {
    standard: ["team", "home", "github", "machine", "auth", "session"],
    // リポジトリは App のインストールより先に作る。後に作ると、GitHub で App の対象に足す手が要る
    beginner: ["team", "account", "repository", "github", "machine", "auth", "session"],
  },
  invited: { standard: ["join", "machine", "auth", "session"], beginner: ["account", "machine", "auth", "session"] },
};

/** 必須の認証（GitHub と Claude アカウント）がそろっているか */
export function authsReady(value: NdfAuths | undefined): boolean {
  return value !== undefined && REQUIRED_AUTHS.every((kind) => value.statuses.some((s) => s.kind === kind && s.state === "ready"));
}

/** 動作環境がそろったマシン */
export function readyMachines(machines: readonly MachineRow[]): MachineRow[] {
  return machines.filter((m) => !machineNeedsAction(m));
}

/** 道順のステップの並び。「新しく作る」を選んだ人には、最初のリポジトリのステップを GitHub との接続の前に足す */
function stepIds(path: SetupProgress["path"], { beginner, start }: SetupFacts): readonly SetupStepId[] {
  const ids = STEP_IDS[path][beginner === null ? "standard" : "beginner"];
  if (path !== "first" || start !== "new" || ids.includes("repository")) return ids;
  return ids.flatMap((id) => (id === "github" ? ["repository", id] : [id]));
}

/** 招待された人か。席はあるが、持ち主のチームが 1 つも無い */
export function isInvited(teams: readonly { my_role: string }[]): boolean {
  return teams.length > 0 && teams.every((t) => t.my_role !== "owner");
}

/** 今の状態から、ステップごとの状態を決める。チーム・マシン・セッションのどれかを読めていなければ null（分からないまま案内しない） */
export function setupProgress(facts: SetupFacts): SetupProgress | null {
  const { teams, machines, sessions, beginner } = facts;
  if (teams === null || machines === null || sessions === null) return null;
  const joined = isInvited(teams);
  // 招待された人も、始まりを選ぶと、自分のチームを作る所から始める
  const invited = joined && facts.start === null;
  const path = invited ? "invited" : "first";
  const ids = stepIds(path, facts);
  const owned = new Set(teams.filter((t) => t.my_role === "owner").map((t) => t.team_id));
  const usable = readyMachines(machines);
  // 組織の管理者の承認を待つ間は、導入がまだ無いので済んでいない
  const connected = (facts.installations ?? []).some((i) => owned.has(i.team_id) && i.state === "active");
  const githubAuthed = usable.some((m) => facts.auths.get(m.machine_id)?.statuses.some((s) => s.kind === "github" && s.state === "ready") === true);
  const done: Record<SetupStepId, boolean> = {
    team: teams.length > 0 && !joined,
    join: joined,
    home: facts.homePassed,
    // GitHub の側の結果を読めれば、本人の印が無くても済んだと決まる
    account: beginner?.account === true || connected || githubAuthed,
    repository: facts.repositoryPassed || connected,
    github: connected,
    machine: usable.length > 0,
    auth: usable.some((m) => authsReady(facts.auths.get(m.machine_id))),
    session: sessions > 0,
  };
  // 後のステップが前のステップの結果を使う。GitHub の承認を待つ間も、マシンの登録と NDF の認証へは進める
  const needs: Record<SetupStepId, readonly SetupStepId[]> = {
    team: [],
    join: [],
    home: [],
    account: [],
    repository: beginner === null ? [] : ["account"],
    github: (["team", "account", "repository"] as const).filter((id) => ids.includes(id)),
    machine: [],
    auth: ["machine"],
    session: invited ? ["machine", "auth"] : ["team", "github", "machine", "auth"],
  };
  const steps = ids.map((id): SetupStep => {
    if (done[id]) return { id, state: "done" };
    const waiting = needs[id].find((need) => !done[need]);
    return waiting === undefined ? { id, state: "open" } : { id, state: "blocked", blockedBy: waiting };
  });
  return {
    path,
    beginner: beginner !== null,
    steps,
    remaining: steps.filter((s) => s.state !== "done").length,
    joined: joined ? teams.map((t) => t.name) : [],
  };
}

/**
 * 1 つずつ開く形（ビギナーモード）で、今開くステップ。名前を押して選んだものが進められればそれ、無ければ済んでいない最初のもの。
 * 選べるようにするのは、GitHub の組織の承認を待つ間も、後のステップへ進めるようにするため
 */
export function currentStep(steps: readonly SetupStep[], picked: SetupStepId | null): SetupStepId | null {
  const open = steps.filter((s) => s.state === "open");
  return (open.find((s) => s.id === picked) ?? open[0])?.id ?? null;
}

/**
 * セットアップの途中か。自分のセッションがあるか、この端末でセットアップを一度終えた印があれば途中でない。
 * 一度終えた後に欠けたもの（マシンを外したなど）は、セットアップへ戻さず設定の「要対応」で出す。
 * 印を読み終わる前（undefined）と、セッションを読めていないときは途中と言わない
 */
export function setupActive(sessions: number | null, finishedOnce: boolean | undefined): boolean {
  if (sessions === null || finishedOnce === undefined) return false;
  return !finishedOnce && sessions === 0;
}

// 枠が読んだ形（session-feed.ts）に合わせ、名前とメインの印は省けるものとして受ける
type ProjectRow = Pick<ListRow<"projects.list">, "project_id" | "team_id"> & { name?: string | null };
type RepositoryRow = Pick<ListRow<"repositories.list">, "project_id" | "github_repo"> & { primary?: boolean | null };

/**
 * 最初のセッションを始める 1 手（fewer-actions.md の「セットアップ」の 14）。
 * start は、あるプロジェクトのメインのリポジトリで始める。create は、プロジェクトを作ってから始める。none は、始められるものが無い
 */
export type FirstSession =
  | { kind: "start"; projectId: string; projectName: string; repository: string }
  | { kind: "create"; teamId: string; projectName: string; repository: string; candidates: readonly string[] }
  | { kind: "none" };

export type FirstSessionFacts = {
  // 見られるプロジェクトとそのリポジトリ（枠が読んだもの）
  projects: readonly ProjectRow[];
  repositories: readonly RepositoryRow[];
  // 持ち主のチーム（プロジェクトを作れる）
  owned: readonly string[];
  // 持ち主のチームに結んだ、使えるリポジトリ
  available: readonly string[];
  // プロジェクトを作るときに選んだリポジトリ。選んでいなければ null（候補の先頭）
  chosen: string | null;
  // セットアップで作ったプロジェクト。枠の一覧に載る前でも、作り直さずにそれで始める
  created: { projectId: string; teamId: string; projectName: string; repository: string } | null;
  // 「新しく作る」で、今使えるようにしたリポジトリ。無ければ null
  made: string | null;
};

/** リポジトリの名前（owner/name の name）を、作るプロジェクトの名前にする */
const projectNameOf = (repository: string): string => repository.slice(repository.indexOf("/") + 1);

/**
 * 最初のセッションをどう始めるかを決める。プロジェクトがあれば、作らずにそれで始める（招待された人と、作った後に開始が失敗したとき）。
 * プロジェクトを二重に作らないよう、セットアップで作ったものは一覧に載る前から使う
 */
export function firstSession({ projects, repositories, owned, available, chosen, created, made }: FirstSessionFacts): FirstSession {
  if (created !== null) return { kind: "start", projectId: created.projectId, projectName: created.projectName, repository: created.repository };
  const primaryOf = (projectId: string) => repositories.find((r) => r.project_id === projectId && r.primary === true) ?? repositories.find((r) => r.project_id === projectId);
  // 新しく作ったリポジトリは、前からあるプロジェクトで始めず、そのプロジェクトを作る
  const isNew = made !== null && available.includes(made) && !repositories.some((r) => r.github_repo === made);
  for (const project of isNew ? [] : projects) {
    const repository = primaryOf(project.project_id);
    if (repository !== undefined) return { kind: "start", projectId: project.project_id, projectName: project.name ?? project.project_id, repository: repository.github_repo };
  }
  const teamId = owned[0];
  const repository = [chosen, made].find((repo) => repo !== null && available.includes(repo)) ?? available[0];
  if (teamId === undefined || repository === undefined) return { kind: "none" };
  return { kind: "create", teamId, projectName: projectNameOf(repository), repository, candidates: available };
}
