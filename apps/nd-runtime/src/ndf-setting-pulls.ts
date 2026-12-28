import { type MachineNdfPull, NDF_CHANGE_BATCH_MAX, type NdfPullResult, type NdfSettingsResponse } from "@nd-factory/contracts/machine-endpoint";
import { NDF_SETTING_TEXT_MAX, NDF_SETTING_VALUE_MAX, type NdfPullProblem, ndfPullOutcome, ndfPullState, type NdfSettingDefinition } from "@nd-factory/contracts/rows/local";
import { ndfSettingRefusal } from "@nd-factory/core/ndf-setting";
import { redact } from "@nd-factory/core/redact";
import { isSameSubPatrol, ndfSubPatrolOf, readSubPatrol, SUB_PATROLS_KEY, subPatrolsWritable, withSubPatrol } from "@nd-factory/core/sub-patrols";
import { SESSION_DOCKERFILE_PATH, sessionDockerfileViolations } from "@nd-factory/core/session-dockerfile";
import { z } from "zod";
import { cut } from "./approvals.ts";
import type { CommandResult, CommandRunner } from "./command.ts";
import { readNdfSettings, type SettingsRunner, shortPath } from "./ndf-settings.ts";

// ndf設定のリポジトリの変更を、一時のコンテナの session.sh で Pull Request にする（docs/nd-factory/detail/ndf-settings.md の「リポジトリの変更」）。
// API が乗っ取られても書ける範囲が広がらないよう、自分で読んだ定義と、使用するチームで照らす

/** clone・push・Pull Request の作成を含めて待つ上限 */
const PULL_TIMEOUT_MS = 300_000;
/** 今だけ打てなかった変更を、試し直すまで */
const RETRY_MS = 60_000;
/** 宛て先の今の値を読んで重ねる試みの上限。読んだ後にほかの変更が入ったときだけ、2 回より多く打つ */
const MERGE_TRIES = 3;
/** 変更の ID の末尾。ブランチの名前が変更ごとに決まるので、打ち直しても Pull Request は増えない */
const BRANCH_ID_LENGTH = 12;

/** session.sh の settings-pull の終了コードが示す失敗の種類 */
const PROBLEMS: Readonly<Record<number, NdfPullProblem>> = { 10: "github_login_required", 11: "repo_not_writable", 12: "clone_failed", 20: "push_refused", 21: "setting_refused", 22: "pull_request_failed" };
/** 試し直せば通りうる終了コード。19 は打つ間に GitHub の側が進んだ、ほかは Docker がコンテナを動かせなかった */
const TEMPORARY: ReadonlySet<number> = new Set([19, 124, 125, 126, 127, 137]);

// dockerfile_conflict は、宛て先の Dockerfile が見ていた中身と違ったときの今の中身（無ければ null）
const answer = z.object({ state: ndfPullState.extract(["open", "merged", "closed", "unchanged", "conflict"]), number: ndfPullOutcome.number, conflicts: z.array(z.object({ key: z.string(), current: z.string().nullable() })), dockerfile_conflict: ndfPullOutcome.dockerfile_conflict });
type Judged = Pick<NdfPullResult, "state"> & Partial<NdfPullResult>;
const failed = (problem: NdfPullProblem, text = ""): Judged => ({ state: "failed", problem, text });

/** フロントへ送る今の値。伏せた値と比べられるよう、読み取りと同じ伏せ方をする */
function shownValue(value: string | null): string | null {
  const shown = value === null ? null : JSON.stringify(redact(JSON.parse(value)));
  return shown === null || shown.length > NDF_SETTING_VALUE_MAX ? null : shown;
}

const answerOf = (stdout: string): z.infer<typeof answer> => answer.parse(JSON.parse(stdout.trim().split("\n").at(-1) ?? ""));

/** session.sh の答え。今だけ打てなければ null */
function outcomeOf({ code, stdout, stderr }: CommandResult): Judged | null {
  if (code === 0) {
    const { state, number, conflicts, dockerfile_conflict } = answerOf(stdout);
    return { state, number, conflicts: conflicts.map(({ key, current }) => ({ key, current: shownValue(current) })), ...(dockerfile_conflict === undefined ? {} : { dockerfile_conflict }) };
  }
  return TEMPORARY.has(code) ? null : failed(PROBLEMS[code] ?? "pull_request_failed", cut(shortPath(String(redact(stderr.trim()))), NDF_SETTING_TEXT_MAX));
}

export type NdfSettingPulls = {
  /** 受け取った変更を裏で 1 つずつ処理する。処理の途中のものと結果を送っていないものは二重に受けない。返る約束は、すべて試し終わると解ける */
  accept(given: NdfSettingsResponse["repositories"]): Promise<void>;
  /** まだ送っていない結果 */
  results(): readonly NdfPullResult[];
  sent(results: readonly NdfPullResult[]): void;
};

export function createNdfSettingPulls(deps: {
  readonly docker: CommandRunner;
  /** 一時のコンテナで session.sh を打つ引数。イメージがまだ無ければ null */
  readonly argsOf: () => Promise<((command: readonly string[]) => readonly string[]) | null>;
  /** 一時のコンテナの NDF（定義を読む）。イメージがまだ無ければ null */
  readonly runner: () => Promise<SettingsRunner | null>;
  readonly now: () => number;
  readonly signal?: AbortSignal | undefined;
  readonly onResult: () => void;
  readonly onProblem: () => void;
}): NdfSettingPulls {
  const queue = new Map<string, MachineNdfPull>();
  const retryAt = new Map<string, number>();
  const done = new Map<string, NdfPullResult>();
  let enabledTeams: readonly string[] = [];
  let working: Promise<void> | null = null;

  const definitions = async (): Promise<readonly NdfSettingDefinition[] | null> => {
    const run = await deps.runner();
    return (run === null ? null : await readNdfSettings(run, null))?.definitions?.items ?? null;
  };

  /** session.sh を、一時のコンテナで 1 回打つ。イメージがまだ無ければ null */
  const send = async (command: readonly string[], input: object): Promise<CommandResult | null> => {
    const argsOf = await deps.argsOf();
    return argsOf === null ? null : await deps.docker(argsOf(command), { input: JSON.stringify(input), timeoutMs: PULL_TIMEOUT_MS, ...(deps.signal === undefined ? {} : { signal: deps.signal }) });
  };

  /**
   * サブリポジトリの巡回の変更。`queue.sub_patrols` は全部のサブリポジトリの値を 1 つのキーに持つので、宛て先の今の値に、変えるサブリポジトリの値だけを重ねて書く。
   * サーバーが前に受け取った値は使わない。今の値は、settings-pull が「見ていた値と違う」と断るときに返す `current` で読む（断るときは何も書かない）
   */
  const applySubPatrol = async (command: readonly string[], { repository, value, expected }: NonNullable<MachineNdfPull["sub_patrol"]>): Promise<Judged | null> => {
    const known = await definitions();
    if (known === null) return null;
    if (!subPatrolsWritable(known)) return failed("setting_refused", SUB_PATROLS_KEY);
    // 初めは、見ていた値だけが書いてあると見て打つ。違えば、断られて今の値が分かる
    let current = expected.mode === "unset" ? null : JSON.stringify(withSubPatrol(null, repository, expected));
    for (let tried = 0; tried < MERGE_TRIES; tried += 1) {
      const merged = withSubPatrol(current === null ? null : JSON.parse(current), repository, value);
      const result = await send(command, { changes: [{ key: SUB_PATROLS_KEY, value: JSON.stringify(merged), expected: current }] });
      if (result === null) return null;
      const conflict = result.code === 0 ? answerOf(result.stdout) : null;
      if (conflict?.state !== "conflict") return outcomeOf(result);
      current = conflict.conflicts.find(({ key }) => key === SUB_PATROLS_KEY)?.current ?? null;
      const values: unknown = current === null ? null : JSON.parse(current);
      const now = readSubPatrol(values, repository);
      if (now === null) return failed("setting_refused", SUB_PATROLS_KEY);
      if (!isSameSubPatrol(now, expected) && !isSameSubPatrol(now, value)) return { state: "conflict", conflicts: [{ key: SUB_PATROLS_KEY, current: now.mode === "unset" ? null : shownValue(JSON.stringify(ndfSubPatrolOf(now))) }] };
    }
    return null;
  };

  const apply = async ({ change_id, team_id, repository, number, changes, dockerfile, prepare, sub_patrol }: MachineNdfPull): Promise<Judged | null> => {
    if (!enabledTeams.includes(team_id)) return number === null ? failed("repo_not_allowed") : null;
    // プロジェクトの Dockerfile は、組み立てる前と同じ守りの検査に通す（project-images.md の「守り」）
    if (number === null && dockerfile?.content != null && sessionDockerfileViolations(dockerfile.content).length > 0) return failed("setting_refused", SESSION_DOCKERFILE_PATH);
    if (number === null && changes.length > 0) {
      const known = await definitions();
      if (known === null) return null;
      const refused = changes.find(({ key, value }) => ndfSettingRefusal(known.find((d) => d.key === key), "repo", value) !== null);
      if (refused !== undefined) return failed("setting_refused", refused.key);
    }
    const [make, branch] = prepare === true ? ["settings-prepare", "nd-factory/ndf-prepare-"] : ["settings-pull", "nd-factory/ndf-settings-"];
    const command = number === null ? [make, repository, `${branch}${change_id.slice(-BRANCH_ID_LENGTH)}`] : ["settings-pull-state", repository, String(number)];
    if (number === null && sub_patrol !== undefined) return applySubPatrol(command, sub_patrol);
    const result = await send(command, { changes, ...(dockerfile === undefined ? {} : { dockerfile }) });
    const judged = result === null ? null : outcomeOf(result);
    // 状態を読めなかっただけでは、開いている Pull Request を失敗にしない
    return number !== null && judged?.state === "failed" ? null : judged;
  };

  const work = async (): Promise<void> => {
    for (const [id, pull] of queue) {
      const judged = await apply(pull).catch(() => {
        deps.onProblem();
        return null;
      });
      queue.delete(id);
      if (judged === null) {
        retryAt.set(id, deps.now() + RETRY_MS);
        continue;
      }
      retryAt.delete(id);
      done.set(id, { change_id: pull.change_id, number: null, conflicts: [], problem: null, text: "", ...judged });
      deps.onResult();
    }
  };

  return {
    accept: (given) => {
      if (given === undefined) return working ?? Promise.resolve();
      enabledTeams = given.enabled_team_ids;
      for (const pull of given.pulls) {
        const id = pull.change_id;
        if (!queue.has(id) && !done.has(id) && (retryAt.get(id) ?? 0) <= deps.now()) queue.set(id, pull);
      }
      working ??= work().finally(() => {
        working = null;
      });
      return working;
    },
    results: () => [...done.values()].slice(0, NDF_CHANGE_BATCH_MAX),
    sent: (results) => {
      for (const result of results) if (done.get(result.change_id) === result) done.delete(result.change_id);
    },
  };
}
