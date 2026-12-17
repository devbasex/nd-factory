import type { ListRow } from "../../app/operations.ts";
import type { NdfAuths } from "../me-ndf-auths.tsx";
import { machineNeedsAction } from "../settings/attention.ts";

// サインイン直後のセットアップ（R18。web-screens.md の「サインイン直後のセットアップ」）の 5 つのステップを、今の状態から決める。
// 保存した印は使わない。途中で閉じても、別の端末で進めても、開き直すと今の状態から続きが出る

type MachineRow = ListRow<"machines.list">;
type TeamRow = Pick<ListRow<"teams.list">, "team_id" | "name" | "my_role">;
type InstallationRow = Pick<ListRow<"github_installations.list">, "team_id" | "state">;

/** ステップ。最初の 1 人は team・github・machine・auth・session、招待された人は join・machine・auth・session */
export type SetupStepId = "team" | "join" | "github" | "machine" | "auth" | "session";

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
};

export type SetupProgress = {
  // first は最初の 1 人、invited は招待されてチームに加わった人
  path: "first" | "invited";
  steps: readonly SetupStep[];
  // 済んでいないステップの数
  remaining: number;
  // 参加したチームの名前（招待された人に見せる）
  joined: readonly string[];
};

const REQUIRED_AUTHS = ["github", "claude"] as const;

/** 必須の認証（GitHub と Claude アカウント）がそろっているか */
export function authsReady(value: NdfAuths | undefined): boolean {
  return value !== undefined && REQUIRED_AUTHS.every((kind) => value.statuses.some((s) => s.kind === kind && s.state === "ready"));
}

/** 動作環境がそろったマシン */
export function readyMachines(machines: readonly MachineRow[]): MachineRow[] {
  return machines.filter((m) => !machineNeedsAction(m));
}

/** 招待された人か。席はあるが、持ち主のチームが 1 つも無い */
function isInvited(teams: readonly TeamRow[]): boolean {
  return teams.length > 0 && teams.every((t) => t.my_role !== "owner");
}

/** 今の状態から、ステップごとの状態を決める。チーム・マシン・セッションのどれかを読めていなければ null（分からないまま案内しない） */
export function setupProgress(facts: SetupFacts): SetupProgress | null {
  const { teams, machines, sessions } = facts;
  if (teams === null || machines === null || sessions === null) return null;
  const invited = isInvited(teams);
  const owned = new Set(teams.filter((t) => t.my_role === "owner").map((t) => t.team_id));
  const usable = readyMachines(machines);
  const done: Record<SetupStepId, boolean> = {
    team: teams.length > 0,
    join: invited,
    // 組織の管理者の承認を待つ間は、導入がまだ無いので済んでいない
    github: (facts.installations ?? []).some((i) => owned.has(i.team_id) && i.state === "active"),
    machine: usable.length > 0,
    auth: usable.some((m) => authsReady(facts.auths.get(m.machine_id))),
    session: sessions > 0,
  };
  // 後のステップが前のステップの結果を使う。GitHub の承認を待つ間も、マシンの登録と NDF の認証へは進める
  const needs: Record<SetupStepId, readonly SetupStepId[]> = {
    team: [],
    join: [],
    github: ["team"],
    machine: [],
    auth: ["machine"],
    session: invited ? ["machine", "auth"] : ["team", "github", "machine", "auth"],
  };
  const ids: readonly SetupStepId[] = invited ? ["join", "machine", "auth", "session"] : ["team", "github", "machine", "auth", "session"];
  const steps = ids.map((id): SetupStep => {
    if (done[id]) return { id, state: "done" };
    const waiting = needs[id].find((need) => !done[need]);
    return waiting === undefined ? { id, state: "open" } : { id, state: "blocked", blockedBy: waiting };
  });
  return {
    path: invited ? "invited" : "first",
    steps,
    remaining: steps.filter((s) => s.state !== "done").length,
    joined: invited ? teams.map((t) => t.name) : [],
  };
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
