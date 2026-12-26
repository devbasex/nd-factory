import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DECLARATION = join(ROOT, ".ndf", "project.json");

/** ジョブの手順の解いた値のうち、このテストが読む鍵 */
export type Step = {
  name?: unknown;
  uses?: unknown;
  with?: Record<string, unknown> | null;
  run?: unknown;
  env?: Record<string, unknown> | null;
  if?: unknown;
  "continue-on-error"?: unknown;
};

/** ジョブの解いた値のうち、このテストが読む鍵 */
export type Job = {
  outputs?: Record<string, unknown> | null;
  name?: unknown;
  permissions?: unknown;
  strategy?: { matrix?: unknown; "fail-fast"?: unknown } | null;
  if?: unknown;
  environment?: unknown;
  needs?: unknown;
  uses?: unknown;
  with?: Record<string, unknown> | null;
  secrets?: unknown;
  steps?: Step[] | null;
  env?: Record<string, unknown> | null;
  "continue-on-error"?: unknown;
  container?: { image?: unknown; options?: unknown } | null;
};

/** ワークフローの解いた値のうち、このテストが読む鍵 */
export type Workflow = {
  on?: unknown;
  permissions?: unknown;
  concurrency?: unknown;
  jobs?: Record<string, Job | null>;
};

export type LoadedWorkflow = { path: string; text: string; doc: Workflow };

/** 木の根からの相対の `path` の YAML を読み、解いた値と元の文字列を返す。解けないか鍵と値の組でなければ例外 */
export function loadWorkflowFile(root: string, path: string): LoadedWorkflow {
  const text = readFileSync(join(root, path), "utf8");
  // yaml は YAML 1.2 で読むので、鍵 `on` は真偽値にならない。書き誤りと重なった鍵は parse が例外にする
  const doc: unknown = parse(text);
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error(`ワークフローが鍵と値の組でない: ${path}`);
  }
  return { path, text, doc: doc as Workflow };
}

/** `.github/workflows/` の `*.yml`・`*.yaml` を読み、解いた値と元の文字列を返す。解けなければ例外 */
export function loadWorkflows(root: string): LoadedWorkflow[] {
  const dir = join(root, ".github", "workflows");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .sort()
    .map((name) => loadWorkflowFile(root, join(".github", "workflows", name)));
}

/** `jobs` の鍵の名前を返す */
export function jobNames(doc: Workflow): string[] {
  return doc.jobs ? Object.keys(doc.jobs) : [];
}

/**
 * ジョブが GitHub へ報告するチェックの名前を返す。`name` があればその値、無ければ `jobs` の鍵。
 * 行列のジョブは GitHub が名前に行列の値を足すため、宣言の名前と合わない印を付けて返す
 */
export function checkNames(doc: Workflow): string[] {
  return Object.entries(doc.jobs ?? {}).map(([id, job]) => {
    const name = typeof job?.name === "string" ? job.name : id;
    return job?.strategy?.matrix === undefined ? name : `${name} (行列の値つき)`;
  });
}

/** `on` の起動の名前（文字列・配列・鍵の 3 つの書き方）。`on` が無ければ空 */
export function triggerNames(doc: Workflow): string[] {
  const on = doc.on;
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on.filter((name): name is string => typeof name === "string");
  if (on !== null && typeof on === "object") return Object.keys(on);
  return [];
}

/** `on` が `pull_request` を持つか（文字列・配列・鍵の 3 つの書き方） */
export function triggersPullRequest(doc: Workflow): boolean {
  return triggerNames(doc).includes("pull_request");
}

/** 秘密を受ける再利用できるワークフローと、検査用の非公開リポジトリへ写す呼び出しのワークフローの見本のパス */
const SECRET_WORKFLOW_PATH = join(".github", "workflows", "leak-check-secret.yml");
export const CALLER_PATH = join("docs", "operations", "leak-check-caller.yml");

/**
 * ワークフローごとに許す起動（#96 #101 の決定 4）。禁止の起動ではなく許す起動を挙げ、点検していない起動
 * （`pull_request_target`・`workflow_run`・`issue_comment` など）を足すと落とす
 */
const ALLOWED_TRIGGERS: { secret: string[]; caller: string[]; others: string[] } = {
  secret: ["workflow_call"],
  caller: ["workflow_dispatch"],
  others: ["push", "pull_request", "schedule", "workflow_dispatch"],
};

/** 許す起動に無い起動を `<パス>#on.<起動>` の形で返す */
export function triggerViolations(workflows: LoadedWorkflow[], caller: LoadedWorkflow): string[] {
  const allowedFor = (workflow: LoadedWorkflow) => {
    if (workflow === caller) return ALLOWED_TRIGGERS.caller;
    if (workflow.path === SECRET_WORKFLOW_PATH) return ALLOWED_TRIGGERS.secret;
    return ALLOWED_TRIGGERS.others;
  };
  return [...workflows, caller].flatMap((workflow) =>
    triggerNames(workflow.doc)
      .filter((name) => !allowedFor(workflow).includes(name))
      .map((name) => `${workflow.path}#on.${name}`),
  );
}

/** 最上位と各ジョブの `permissions` を、場所と値の組で返す */
export function permissionBlocks(doc: Workflow): { scope: string; value: unknown }[] {
  const blocks: { scope: string; value: unknown }[] = [];
  if (doc.permissions !== undefined) blocks.push({ scope: "workflow", value: doc.permissions });
  for (const [name, job] of Object.entries(doc.jobs ?? {})) {
    if (job?.permissions !== undefined) blocks.push({ scope: `jobs.${name}`, value: job.permissions });
  }
  return blocks;
}

/** AWS の資格情報を CI へ渡す書き方。1 つでもあれば CI が資格情報を持つ */
export const CREDENTIAL_WORDS = [
  "configure-aws-credentials",
  "role-to-assume",
  "id-token: write",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "aws-access-key-id",
  "aws-secret-access-key",
  "AWS_PROFILE",
];

export function credentialWords(yaml: string): string[] {
  return CREDENTIAL_WORDS.filter((word) => yaml.includes(word));
}

const READ_ONLY = { contents: "read" };

/**
 * GitHub Pages へ公開するジョブ（#728）。`actions/deploy-pages` は OIDC の token（`id-token: write`）を求めるので、
 * このジョブだけに、公開に要る権限を許す。広げないよう、環境・権限・手順の形をこの値に固定する
 */
const PAGES_WORKFLOW_PATH = join(".github", "workflows", "docs-pages.yml");
const PAGES_DEPLOY_JOB = "docs-deploy";
const PAGES_PERMISSIONS = { pages: "write", "id-token": "write" };
const PAGES_ALLOWED = [`${PAGES_WORKFLOW_PATH}#jobs.${PAGES_DEPLOY_JOB}`, `${PAGES_WORKFLOW_PATH}#id-token: write`];

/** 公開のジョブが、環境 `github-pages` で `actions/deploy-pages` だけを動かす形を外れた所を返す */
export function pagesDeployViolations(workflow: LoadedWorkflow): string[] {
  const job = workflow.doc.jobs?.[PAGES_DEPLOY_JOB];
  const found: string[] = [];
  if (JSON.stringify(job?.permissions) !== JSON.stringify(PAGES_PERMISSIONS)) found.push("permissions");
  if ((job?.environment as { name?: unknown } | undefined)?.name !== "github-pages") found.push("environment");
  const [step, ...rest] = job?.steps ?? [];
  if (rest.length > 0 || !/^actions\/deploy-pages@[0-9a-f]{40}$/.test(String(step?.uses))) found.push("steps");
  if (workflow.text.split("id-token: write").length !== 2) found.push("id-token");
  return found;
}

/** `permissions` が `{ contents: read }` だけでない場所。最上位は持たないことも当たる */
function permissionViolations(doc: Workflow): string[] {
  const blocks = permissionBlocks(doc);
  const wrong = blocks.filter((block) => !isReadOnly(block.value)).map((block) => block.scope);
  return blocks.some((block) => block.scope === "workflow") ? wrong : ["workflow", ...wrong];
}

function isReadOnly(value: unknown): boolean {
  return JSON.stringify(value) === JSON.stringify(READ_ONLY);
}

/**
 * Pull Request で起動するワークフローにあっても、必須のチェックに数えないジョブの鍵。
 * leak-check-push は main への push だけで動き（ジョブの `if:`）、Pull Request のマージを決めない（#96 #101 の決定 3）。
 * e2e-scope は e2e を打つかを決めるだけで、落ちればまとめのジョブ `e2e` が失敗にする（#1779）。
 * schedule-scope と schedule-notify は main の定期の回だけで動く（#1824）
 */
const NOT_REQUIRED_JOBS = ["leak-check-push", "e2e-scope", "schedule-scope", "schedule-notify"];

/** `needs` の 2 つの書き方（文字列・配列）を、ジョブの鍵の並びにそろえる */
export function needsOf(job: Job | null | undefined): string[] {
  const needs = job?.needs;
  if (typeof needs === "string") return [needs];
  if (Array.isArray(needs)) return needs.filter((name): name is string => typeof name === "string");
  return [];
}

/** まとめのジョブ（matrix のジョブを `needs` に挙げる、matrix でないジョブ）と、matrix のジョブの組 */
export type ShardGroup = { shard: string; gate: string };

/** 1 つのまとめのジョブにつながる matrix のジョブを、まとめのジョブと組にして返す。つながるジョブが 0 か 2 以上の matrix のジョブは返さない */
export function shardGroups(doc: Workflow): ShardGroup[] {
  const jobs = Object.entries(doc.jobs ?? {});
  return jobs.flatMap(([shard, job]) => {
    if (job?.strategy?.matrix === undefined) return [];
    const gates = jobs.filter(([, other]) => other?.strategy?.matrix === undefined && needsOf(other).includes(shard));
    const [only] = gates;
    return gates.length === 1 && only ? [{ shard, gate: only[0] }] : [];
  });
}

/** e2e を打つかを決めるジョブの鍵と、文書だけの Pull Request でシャードとまとめのジョブを飛ばす条件（#1779） */
const E2E_SCOPE_JOB = "e2e-scope";
/** e2e-scope は、全体の回が成功したコミットの定期の回で飛ぶ */
const E2E_SCOPE_IF = "${{ !cancelled() && needs.schedule-scope.outputs.full != 'false' }}";
/** スクリーンショットの比べは、e2e に関わらない変更だけの Pull Request と、e2e-scope が飛ばされた回で飛ぶ。e2e-scope が落ちたときは動く */
const E2E_SCREENS_JOB = "e2e-screens";
const E2E_SCREENS_IF = "${{ !cancelled() && needs.e2e-scope.outputs.e2e != 'false' && needs.e2e-scope.result != 'skipped' }}";
const E2E_SHARD_IF = "${{ !cancelled() && needs.e2e-scope.outputs.e2e == 'true' }}";
const E2E_GATE_IF = "${{ always() && needs.e2e-scope.outputs.e2e != 'false' && needs.e2e-scope.result != 'skipped' }}";

/** まとめのジョブ `check` は、全体の回が既に成功したコミットの定期の回でだけ飛ぶ（#1953） */
const CHECK_GATE_IF = "${{ always() && needs.schedule-scope.outputs.full != 'false' }}";

/**
 * まとめのジョブに許す if。どれも取り消し・失敗では動き、e2e に関わらない変更だけの Pull Request と、
 * 全体の回が既に成功したコミットの定期の回（e2e-scope が飛ばされた）のほかでは飛ばない
 */
const GATE_IFS = ["${{ always() }}", E2E_GATE_IF, CHECK_GATE_IF];

/** シャードの結果を判定する手順の名前 */
const SHARD_JUDGE_STEP = "シャードの結果を判定する";

/** まとめのジョブの最初の手順が、シャードのほかに結果を環境の変数で受けて判定するジョブの鍵 */
function judgedJobs(doc: Workflow, gate: string): string[] {
  const { SHARD_RESULT: _shard, ...others } = doc.jobs?.[gate]?.steps?.[0]?.env ?? {};
  return Object.values(others).flatMap((value) => /^\$\{\{ needs\.([\w-]+)\.result \}\}$/.exec(String(value))?.[1] ?? []);
}

const hasConditions = (item: Job | Step | null | undefined) => item?.if !== undefined || item?.["continue-on-error"] !== undefined;

/** どの組も、失敗・取り消し・スキップを成功にしない形かを確認し、外れた所を `jobs.<鍵>#<印>` で返す */
export function shardGroupViolations(workflow: LoadedWorkflow): string[] {
  return shardGroups(workflow.doc).flatMap(({ shard, gate }) => {
    const gateJob = workflow.doc.jobs?.[gate];
    const shardJob = workflow.doc.jobs?.[shard];
    const steps = gateJob?.steps ?? [];
    const found: string[] = [];
    // まとめのジョブが待つのは、判定するジョブ（シャードを含む）と、シャードが待つジョブ（シャードを飛ばすかを決めるもの）だけ
    const expected = new Set([...needsOf(shardJob), shard, ...judgedJobs(workflow.doc, gate)]);
    if (JSON.stringify([...needsOf(gateJob)].sort()) !== JSON.stringify([...expected].sort())) found.push(`jobs.${gate}#needs`);
    if (typeof gateJob?.if !== "string" || !GATE_IFS.includes(gateJob.if)) found.push(`jobs.${gate}#if`);
    const first = steps[0];
    if (
      first?.name !== SHARD_JUDGE_STEP ||
      typeof first.run !== "string" ||
      first.env?.SHARD_RESULT !== `\${{ needs.${shard}.result }}` ||
      steps.filter((step) => step.name === SHARD_JUDGE_STEP).length !== 1
    ) {
      found.push(`jobs.${gate}#judge`);
    }
    if (gateJob?.["continue-on-error"] !== undefined || steps.some((step) => hasConditions(step))) found.push(`jobs.${gate}#conditions`);
    if (shardJob?.strategy?.["fail-fast"] !== false) found.push(`jobs.${shard}#fail-fast`);
    if (shardJob?.["continue-on-error"] !== undefined || (shardJob?.steps ?? []).some((step) => step["continue-on-error"] !== undefined)) {
      found.push(`jobs.${shard}#continue-on-error`);
    }
    return found;
  });
}

/**
 * `ci.yml` の `e2e` の組に固有の形（シャードの総数を `strategy.job-total` から読むこと・件数の突き合わせ・手数の記録を `--all` で集めること・表示の速さの e2e をシャードで打つこと）を
 * 確認し、外れた所を返す。`e2e` をまとめのジョブとする組が無ければ `jobs.e2e#needs` だけを返す
 */
export function e2eGateViolations(ci: LoadedWorkflow): string[] {
  const group = shardGroups(ci.doc).find(({ gate }) => gate === "e2e");
  if (!group) return ["jobs.e2e#needs"];
  const found: string[] = [];
  const shardSteps = ci.doc.jobs?.[group.shard]?.steps ?? [];
  const shardRun = shardSteps.find((step) => typeof step.run === "string" && step.run.includes("--shard="));
  if (
    shardRun?.env?.SHARD_TOTAL !== "${{ strategy.job-total }}" ||
    shardRun.env.SHARD_INDEX !== "${{ matrix.shard }}" ||
    !(shardRun.run as string).includes('--shard="$SHARD_INDEX/$SHARD_TOTAL"') ||
    // ルートの e2e は内側の npm run を呼ぶので、`npm run e2e -- --shard=…` は Playwright へ届かず全件を打つ。ワークスペースを直に指す
    !/^npm run e2e -w apps\/web -- --shard=/.test((shardRun.run as string).trim())
  ) {
    found.push(`jobs.${group.shard}#total`);
  }
  // 表示の速さの上限は別の設定で流すので、手順が落ちても件数の突き合わせには出ない
  if (!shardSteps.some((step) => step.run === 'npm run e2e:speed -w apps/web -- --shard="$SHARD_INDEX/$SHARD_TOTAL"' && step.if === undefined && step.env?.SHARD_TOTAL === "${{ strategy.job-total }}" && step.env.SHARD_INDEX === "${{ matrix.shard }}")) {
    found.push(`jobs.${group.shard}#speed`);
  }
  const lines = runsOf(ci.doc.jobs?.e2e).flatMap((run) => run.split("\n"));
  if (!lines.some((line) => line.includes("executed-tests-cli.ts --list ") && line.includes("--report "))) found.push("jobs.e2e#executed");
  if (!lines.some((line) => line.includes("merge-timings-cli.ts --all --ci-run "))) found.push("jobs.e2e#timings");
  found.push(...e2eScopeViolations(ci, group.shard));
  return found;
}

/** e2e を打つかを決める手順の run（基点と先端は Pull Request の値を環境の変数で渡す） */
const E2E_SCOPE_RUN = 'node tools/checks/src/e2e-scope.ts "$PR_BASE_SHA" "$PR_HEAD_SHA" >> "$GITHUB_OUTPUT"';

/**
 * 文書だけの Pull Request でシャードを飛ばす形（#1779）を確認し、外れた所を返す。シャードは e2e-scope の出力が 'true' のときだけ動き、
 * まとめのジョブは出力が 'false' のときだけ飛ぶ（e2e-scope が落ちて出力が空なら、まとめのジョブが動いて失敗にする）
 */
function e2eScopeViolations(ci: LoadedWorkflow, shard: string): string[] {
  const found: string[] = [];
  const shardJob = ci.doc.jobs?.[shard];
  if (JSON.stringify(needsOf(shardJob)) !== JSON.stringify([E2E_SCOPE_JOB]) || shardJob?.if !== E2E_SHARD_IF) found.push(`jobs.${shard}#scope`);
  if (ci.doc.jobs?.e2e?.if !== E2E_GATE_IF) found.push("jobs.e2e#scope");
  const screens = ci.doc.jobs?.[E2E_SCREENS_JOB];
  if (JSON.stringify(needsOf(screens)) !== JSON.stringify([E2E_SCOPE_JOB]) || screens?.if !== E2E_SCREENS_IF) found.push(`jobs.${E2E_SCREENS_JOB}#scope`);
  const scope = ci.doc.jobs?.[E2E_SCOPE_JOB] as (Job & { outputs?: Record<string, unknown> }) | null | undefined;
  const steps = scope?.steps ?? [];
  const run = steps.find((step) => step.run === E2E_SCOPE_RUN);
  const checkout = steps.find((step) => typeof step.uses === "string" && step.uses.startsWith("actions/checkout@"));
  if (
    !scope ||
    scope.if !== E2E_SCOPE_IF ||
    JSON.stringify(needsOf(scope)) !== JSON.stringify([SCHEDULE_SCOPE_JOB]) ||
    scope.outputs?.e2e !== "${{ steps.scope.outputs.e2e }}" ||
    (run as (Step & { id?: unknown }) | undefined)?.id !== "scope" ||
    run?.env?.PR_BASE_SHA !== "${{ github.event.pull_request.base.sha }}" ||
    run.env.PR_HEAD_SHA !== "${{ github.event.pull_request.head.sha }}" ||
    // 構文の解析に、入れた依存を使う
    !steps.slice(0, steps.indexOf(run as Step)).some((step) => step.run === "npm ci") ||
    steps.some((step) => hasConditions(step)) ||
    checkout?.with?.["fetch-depth"] !== 0
  ) {
    found.push(`jobs.${E2E_SCOPE_JOB}#run`);
  }
  return found;
}

/** 定期の回で、先頭のコミットで全体の回が既に成功したかを決めるジョブと、失敗を Issue で知らせるジョブ（#1824） */
const SCHEDULE_SCOPE_JOB = "schedule-scope";
const SCHEDULE_NOTIFY_JOB = "schedule-notify";

/** 定期の回でだけ動くジョブの if */
const SCHEDULE_ONLY_IF = "github.event_name == 'schedule'";

/** 定期の回で全体の回が既に成功していれば飛ばし、それ以外（Pull Request・push・手動・schedule-scope の失敗）では動く if */
const FULL_IF = "${{ !cancelled() && needs.schedule-scope.outputs.full != 'false' }}";

/** 定期の回でジョブが 1 つでも落ちたときだけ動く if */
const NOTIFY_IF = "${{ always() && github.event_name == 'schedule' && contains(needs.*.result, 'failure') }}";

const SCHEDULE_SCOPE_RUN = 'node tools/checks/src/ci-schedule.ts scope "$GITHUB_REPOSITORY" "$GITHUB_SHA" >> "$GITHUB_OUTPUT"';
const SCHEDULE_NOTIFY_RUN = 'node tools/checks/src/ci-schedule.ts notify "$GITHUB_REPOSITORY" "$GITHUB_RUN_ID" "$GITHUB_SHA" "$GITHUB_REF_NAME" "$GITHUB_SERVER_URL"';

/** 定期の 2 つのジョブにだけ許す権限。`issues: write` は知らせるジョブにだけ与える */
const SCHEDULE_PERMISSIONS: Record<string, Record<string, string>> = {
  [SCHEDULE_SCOPE_JOB]: { actions: "read", contents: "read" },
  [SCHEDULE_NOTIFY_JOB]: { actions: "read", contents: "read", issues: "write" },
};

/** 暗黙の success() を外す状態の関数。飛ばされた先祖があっても、if の残りで動くかを決める */
const STATUS_FUNCTIONS = ["!cancelled()", "always()"];

/** `needs` をたどって、ジョブの先祖（直に待つものも含む）の鍵を集める */
export function ancestorsOf(jobs: Record<string, Job | null | undefined>, id: string): Set<string> {
  const found = new Set<string>();
  const queue = [...needsOf(jobs[id])];
  for (let need = queue.shift(); need !== undefined; need = queue.shift()) {
    if (found.has(need)) continue;
    found.add(need);
    queue.push(...needsOf(jobs[need]));
  }
  return found;
}

/** 定期の回の時刻（UTC の時）。1 日 3 回 */
const SCHEDULE_HOURS = [0, 5, 10];

/** `cron` の並びから、毎日動く時（UTC）と、毎時 0 分のものがあるかを読む。毎日でない書き方は読めないとして null */
export function cronHours(crons: readonly string[]): { hours: number[]; onTheHour: boolean } | null {
  const hours: number[] = [];
  let onTheHour = false;
  for (const cron of crons) {
    const [minute, hour, ...rest] = cron.trim().split(/\s+/);
    if (minute === undefined || hour === undefined || rest.join(" ") !== "* * *" || !/^\d+$/.test(minute) || !/^\d+(,\d+)*$/.test(hour)) return null;
    if (Number(minute) === 0) onTheHour = true;
    hours.push(...hour.split(",").map(Number));
  }
  return { hours: hours.sort((a, b) => a - b), onTheHour };
}

/** `ci.yml` の起動の値のうち、このテストが読む鍵 */
type CiTriggers = { schedule?: { cron?: unknown }[] | null };

/**
 * main の全体の ci を定期と手動にまとめる形（#1824）を外れた所を `<場所>#<印>` で返す。
 * push では起動せず（main へ入る中身は main 宛ての Pull Request で確かめ済み。#1841）、定期は UTC の 0・5・10 時台に 1 日 3 回（毎時 0 分を避ける）で、手動でも起動できる。
 * ほかのジョブを待たないジョブ（PR だけの leak-check を除く）は schedule-scope を待ち、全体の回が成功したコミットの定期の回で飛ぶ。
 * schedule-notify は定期の回で落ちたときだけ動き、全体の結果を待つ
 */
export function scheduleViolations(ci: LoadedWorkflow): string[] {
  const found: string[] = [];
  const on = (ci.doc.on ?? {}) as CiTriggers;
  if (triggerNames(ci.doc).includes("push")) found.push("on.push");
  if (!triggerNames(ci.doc).includes("workflow_dispatch") || !triggersPullRequest(ci.doc)) found.push("on.triggers");
  const crons = cronHours((on.schedule ?? []).map((entry) => String(entry.cron)));
  if (!crons || JSON.stringify(crons.hours) !== JSON.stringify(SCHEDULE_HOURS) || crons.onTheHour) found.push("on.schedule");

  const jobs = ci.doc.jobs ?? {};
  const scope = jobs[SCHEDULE_SCOPE_JOB];
  const scopeRun = (scope?.steps ?? []).find((step) => step.run === SCHEDULE_SCOPE_RUN) as (Step & { id?: unknown }) | undefined;
  if (
    scope?.if !== SCHEDULE_ONLY_IF ||
    needsOf(scope).length > 0 ||
    scope.outputs?.full !== "${{ steps.scope.outputs.full }}" ||
    scopeRun?.id !== "scope" ||
    scopeRun.env?.GH_TOKEN !== "${{ github.token }}"
  ) {
    found.push(`jobs.${SCHEDULE_SCOPE_JOB}#run`);
  }

  // まとめのジョブが結果を受け持つジョブは、知らせるジョブが待たなくてよい
  const gated = shardGroups(ci.doc).flatMap(({ gate }) => needsOf(jobs[gate])).filter((id) => id !== SCHEDULE_SCOPE_JOB);
  const roots = Object.entries(jobs).filter(
    ([id, job]) => id !== SCHEDULE_SCOPE_JOB && job?.if !== "github.event_name == 'pull_request'" && needsOf(job).every((need) => need === SCHEDULE_SCOPE_JOB),
  );
  for (const [id, job] of roots) {
    const expectedIf = id === E2E_SCOPE_JOB ? E2E_SCOPE_IF : FULL_IF;
    if (JSON.stringify(needsOf(job)) !== JSON.stringify([SCHEDULE_SCOPE_JOB]) || job?.if !== expectedIf) found.push(`jobs.${id}#full`);
  }
  // schedule-scope は定期の回のほかでは飛ばされる。if に状態の関数が無いと暗黙の success() が先祖まで見て、子孫のジョブがいつも飛ぶ（PR #1837）
  for (const [id, job] of Object.entries(jobs)) {
    if (id === SCHEDULE_SCOPE_JOB || !ancestorsOf(jobs, id).has(SCHEDULE_SCOPE_JOB)) continue;
    if (typeof job?.if !== "string" || !STATUS_FUNCTIONS.some((fn) => (job.if as string).includes(fn))) found.push(`jobs.${id}#status`);
  }

  const notify = jobs[SCHEDULE_NOTIFY_JOB];
  const expected = Object.entries(jobs)
    .filter(([id, job]) => id !== SCHEDULE_NOTIFY_JOB && job?.if !== "github.event_name == 'pull_request'" && !gated.includes(id))
    .map(([id]) => id)
    .sort();
  if (JSON.stringify([...needsOf(notify)].sort()) !== JSON.stringify(expected) || notify?.if !== NOTIFY_IF) found.push(`jobs.${SCHEDULE_NOTIFY_JOB}#needs`);
  const notifyRun = (notify?.steps ?? []).find((step) => step.run === SCHEDULE_NOTIFY_RUN);
  if (!notifyRun || notifyRun.env?.GH_TOKEN !== "${{ github.token }}" || (notify?.steps ?? []).some((step) => hasConditions(step))) {
    found.push(`jobs.${SCHEDULE_NOTIFY_JOB}#run`);
  }

  for (const [id, allowed] of Object.entries(SCHEDULE_PERMISSIONS)) {
    if (JSON.stringify(jobs[id]?.permissions) !== JSON.stringify(allowed)) found.push(`jobs.${id}#permissions`);
  }
  return found;
}

/** 判定の手順の `run` を、シャードの結果の値（と、ほかに判定する結果の環境の変数 `others`）を渡して実行し、終了コードを返す（`bash` を起動できなければ null） */
export function judgeStatus(run: string, result: string, others: Record<string, string> = {}): number | null {
  return spawnSync("bash", ["-e", "-c", run], { env: { PATH: process.env.PATH ?? "", SHARD_RESULT: result, ...others }, encoding: "utf8" }).status;
}

/** 模擬の実行で、動いたジョブが出す出力（ジョブの鍵ごと）。動いたジョブはどれも成功とする */
export type JobOutputs = Record<string, Record<string, string>>;

/** ジョブの結果と出力。`needs.<鍵>.result` と `needs.<鍵>.outputs` に当たる */
type NeedContext = { result: string; outputs: Record<string, string> };

/**
 * ジョブの `if` を、起動の値 `github` と待つジョブの結果 `needs` で評価する。このリポジトリのワークフローが使う式
 * （`==`・`!=`・`&&`・`||`・`!`・括弧・文字列・`always()`・`!cancelled()`・`success()`・`contains(needs.*.result, …)`）だけを読む。
 * 状態の関数の無い式には、GitHub と同じく暗黙の `success()`（待つジョブがすべて成功）を掛ける。取り消しは起きないとする
 */
export function evaluateIf(expr: string | undefined, github: Record<string, unknown>, needs: Record<string, NeedContext>): boolean {
  const body = (expr ?? "true").trim().replace(/^\$\{\{([\s\S]*)\}\}$/, "$1");
  const status = ["always()", "cancelled()", "success()", "failure()"].some((fn) => body.includes(fn));
  const js = body
    .replace(/'([^']*)'/g, (_all, text: string) => JSON.stringify(text))
    .replace(/needs\.\*\.result/g, "Object.values(needs).map((n) => n.result)")
    .replace(/needs\.([\w-]+)/g, (_all, id: string) => `needs[${JSON.stringify(id)}]`)
    .replace(/([!=])=/g, "$1==");
  const success = () => Object.values(needs).every((need) => need.result === "success");
  // 式は、このリポジトリのワークフローのファイルからだけ読む
  const run = new Function("github", "needs", "always", "cancelled", "success", "contains", `return (${js});`) as (...args: unknown[]) => unknown;
  const value = run(github, needs, () => true, () => false, success, (list: unknown[], item: unknown) => list.includes(item));
  return Boolean(value) && (status || success());
}

/**
 * ワークフローの 1 回の実行を模擬し、ジョブごとの結果（動けば success、飛べば skipped）を返す。待つジョブから順に `if` を評価し、
 * 動いたジョブの出力は `outputs` から渡す（無ければ空）。飛んだジョブの出力は空になる
 */
export function simulateRun(doc: Workflow, github: Record<string, unknown>, outputs: JobOutputs = {}): Record<string, string> {
  const jobs = doc.jobs ?? {};
  const done: Record<string, NeedContext> = {};
  for (let left = Object.keys(jobs); left.length > 0; ) {
    const ready = left.filter((id) => needsOf(jobs[id]).every((need) => need in done));
    if (ready.length === 0) throw new Error(`needs が解けない: ${left.join(", ")}`);
    for (const id of ready) {
      const needs = Object.fromEntries(needsOf(jobs[id]).map((need) => [need, done[need] as NeedContext]));
      const condition = jobs[id]?.if;
      const ran = evaluateIf(typeof condition === "string" ? condition : undefined, github, needs);
      done[id] = ran ? { result: "success", outputs: outputs[id] ?? {} } : { result: "skipped", outputs: {} };
    }
    left = left.filter((id) => !ready.includes(id));
  }
  return Object.fromEntries(Object.entries(done).map(([id, { result }]) => [id, result]));
}

/** Pull Request も main の定期・手動の実行も ref ごとのグループ。同じグループのまだ始まっていない古い実行は、新しい実行が取り消す */
const CONCURRENCY_GROUP = "ci-${{ github.ref }}";

/** 動いている実行を取り消すのは Pull Request だけ（main の動いている実行を取り消すと、そのコミットの e2e が失敗に見える） */
const CONCURRENCY_CANCEL = "${{ github.event_name == 'pull_request' }}";

/**
 * Pull Request は新しい push で古い実行を取り消し、main の定期・手動の実行は動いている実行を取り消さず、
 * まだ始まっていない古い実行だけを列から除く形（#1779）かを確認し、外れた所を `concurrency#<印>` で返す
 */
export function concurrencyViolations(workflow: LoadedWorkflow): string[] {
  const concurrency = workflow.doc.concurrency;
  const { group, "cancel-in-progress": cancel } =
    concurrency !== null && typeof concurrency === "object" ? (concurrency as Record<string, unknown>) : {};
  const found: string[] = [];
  if (group !== CONCURRENCY_GROUP) found.push("concurrency#group");
  if (cancel !== CONCURRENCY_CANCEL) found.push("concurrency#cancel");
  return found;
}

/** Pull Request で起動するワークフローのジョブが報告するチェックの名前の和集合（`NOT_REQUIRED_JOBS` の鍵のジョブと、まとめのジョブが判定するジョブを除く） */
function pullRequestChecks(workflows: LoadedWorkflow[]): string[] {
  return workflows
    .filter((workflow) => triggersPullRequest(workflow.doc))
    .flatMap((workflow) => {
      const judged = shardGroups(workflow.doc).flatMap(({ shard, gate }) => [shard, ...judgedJobs(workflow.doc, gate)]);
      const jobs = Object.fromEntries(
        Object.entries(workflow.doc.jobs ?? {}).filter(([id]) => !NOT_REQUIRED_JOBS.includes(id) && !judged.includes(id)),
      );
      return checkNames({ ...workflow.doc, jobs });
    });
}

/** 結合のテストを実行する npm のスクリプト（`vitest.integration.config.ts` を使う） */
const INTEGRATION_COMMAND = "npm run test:integration";

/** 木の根からの相対の `tools/test/` の `*.integration.test.ts` を、並べ替えて返す */
export function integrationFiles(root: string): string[] {
  return readdirSync(join(root, "tools", "test"))
    .filter((name) => name.endsWith(".integration.test.ts"))
    .sort()
    .map((name) => `tools/test/${name}`);
}

/**
 * 前後の空白を除いた 1 行 `line` が、結合のテストのコマンドとして `file`（木の根からの相対）を実行するか。
 * 絞り込みはファイルの相対パスの部分文字列で当て（Vitest の既定）、絞り込みが無いと、すべてのファイルに当たる
 */
function integrationLineRuns(line: string, file: string): boolean {
  if (line !== INTEGRATION_COMMAND && !line.startsWith(`${INTEGRATION_COMMAND} `)) return false;
  const filters = line.slice(INTEGRATION_COMMAND.length).replace(/^\s*--\s*/, "").split(/\s+/).filter(Boolean);
  return filters.length === 0 || filters.some((filter) => file.includes(filter));
}

/**
 * `file`（木の根からの相対）を実行するジョブの鍵を返す。
 * 結合のテストは `npm run test:integration [-- <絞り込み>…]` で実行し、絞り込みはファイルの相対パスの部分文字列で当てる（Vitest の既定）。
 * 絞り込みが無いと、すべてのファイルに当たる
 */
export function integrationJobs(ci: LoadedWorkflow, file: string): string[] {
  return Object.entries(ci.doc.jobs ?? {})
    .filter(([, job]) =>
      runsOf(job)
        .flatMap((run) => run.split("\n"))
        .some((line) => integrationLineRuns(line.trim(), file)),
    )
    .map(([id]) => id);
}

/** どのジョブでも実行されないか、2 つ以上のジョブで実行される結合のテストのファイルを、`<ファイル>: <ジョブの鍵の並び>` で返す */
function integrationJobViolations(ci: LoadedWorkflow, files: string[]): string[] {
  return files.flatMap((file) => {
    const jobs = integrationJobs(ci, file);
    return jobs.length === 1 ? [] : [`${file}: [${jobs.join(", ")}]`];
  });
}

/** gitleaks を置く手順の名前と、許す `run:`（版と要約値を持つ install-gitleaks.sh を 1 行で呼ぶだけ） */
const GITLEAKS_STEP = "gitleaks を固定の版と要約値で置く";
const GITLEAKS_RUN = 'tools/checks/install-gitleaks.sh "$RUNNER_TEMP/gitleaks"';

/** ジョブの手順の `run:` の文字列 */
function runsOf(job: Job | null | undefined): string[] {
  return (job?.steps ?? []).flatMap((step) => (typeof step.run === "string" ? [step.run] : []));
}

/** ジョブと手順の `env` の名前 */
function envNamesOf(job: Job | null | undefined): string[] {
  const names = Object.keys(job?.env ?? {});
  for (const step of job?.steps ?? []) names.push(...Object.keys(step.env ?? {}));
  return names;
}

/** 手順のうち gitleaks を置く手順がちょうど 1 件で、その `run:` が前後の空白を除いて install-gitleaks.sh の 1 行に一致するか */
function isGitleaksInstalledOnce(steps: Step[]): boolean {
  const installs = steps.filter((step) => step.name === GITLEAKS_STEP);
  return installs.length === 1 && typeof installs[0]?.run === "string" && installs[0].run.trim() === GITLEAKS_RUN;
}

/**
 * gitleaks を置く手順が install-gitleaks.sh の 1 行でない、ジョブか手順の `env` に `GITLEAKS_` で始まる名前がある所を
 * `<場所>#<印>` で返す
 */
function gitleaksInstallViolations(scope: string, job: Job | null | undefined): string[] {
  const found: string[] = [];
  if (!isGitleaksInstalledOnce(job?.steps ?? [])) found.push(`${scope}#gitleaks-install`);
  if (envNamesOf(job).some((name) => name.startsWith("GITLEAKS_"))) found.push(`${scope}#gitleaks-env`);
  return found;
}

/**
 * `ci.yml` の `leak-check` と `leak-check-push.yml` の `leak-check-push` の分け方（#96 #101 の決定 3・9、#1824）を外れた所を返す。
 * `leak-check` は Pull Request だけで動き、環境と秘密と必須の変数を持たず、今の木と分岐点から head までを探す。
 * `leak-check-push` は main への push ごとに動き、環境 `leak-scan` で秘密と必須の変数を受け、今の木と到達できるすべてのコミットを
 * 件数だけを出す指定で探す
 */
export function leakJobViolations(ci: LoadedWorkflow, pushWorkflow: LoadedWorkflow): string[] {
  const found: string[] = [];
  const pr = ci.doc.jobs?.["leak-check"];
  const push = pushWorkflow.doc.jobs?.["leak-check-push"];
  found.push(...gitleaksInstallViolations("jobs.leak-check", pr), ...gitleaksInstallViolations("jobs.leak-check-push", push));

  if (pr?.if !== "github.event_name == 'pull_request'") found.push("jobs.leak-check#if");
  if (pr?.environment !== undefined) found.push("jobs.leak-check#environment");
  const prText = JSON.stringify(pr ?? {});
  if (prText.includes("secrets.")) found.push("jobs.leak-check#secrets");
  if (prText.includes("LEAK_CHECK_REQUIRE_PATTERN")) found.push("jobs.leak-check#require");
  const prRuns = runsOf(pr).join("\n");
  if (!/tools\/checks\/leak-scan\.sh dir /.test(prRuns)) found.push("jobs.leak-check#scan-dir");
  if (!/tools\/checks\/leak-scan\.sh git \S+ --range /.test(prRuns)) found.push("jobs.leak-check#scan-range");

  if (push?.if !== "github.event_name == 'push'") found.push("jobs.leak-check-push#if");
  if (push?.environment !== "leak-scan") found.push("jobs.leak-check-push#environment");
  const pushRuns = runsOf(push).join("\n");
  if (!pushRuns.includes("tools/checks/leak-scan-secret.sh dir --count-only")) found.push("jobs.leak-check-push#scan-dir");
  if (!pushRuns.includes("tools/checks/leak-scan-secret.sh git --count-only")) found.push("jobs.leak-check-push#scan-git");
  if (pushRuns.includes("--range")) found.push("jobs.leak-check-push#range");
  if (`${prRuns}\n${pushRuns}`.includes("--details") || `${prRuns}\n${pushRuns}`.includes("--paths")) found.push("jobs#details");
  if (!envNamesOf(push).includes("LEAK_CHECK_REQUIRE_PATTERN")) found.push("jobs.leak-check-push#require");
  return found;
}

/** 秘密を受けるワークフローの `run:` で動かしてよいコマンド（各コマンドの最初の語） */
const SECRET_WORKFLOW_COMMANDS = [
  "git",
  "tools/checks/install-gitleaks.sh",
  "tools/checks/export-tree.sh",
  "tools/checks/leak-scan-secret.sh",
  "echo",
  "exit",
  "[[",
];

/** 秘密を受けるワークフローの `run:` に置かない語 */
const SECRET_WORKFLOW_FORBIDDEN_WORDS = ["git archive", "tar ", "--details", "setup-node", "npm", "npx"];

/** コマンドの最初の語として読み飛ばす語 */
const SHELL_KEYWORDS = ["if", "then", "else", "fi", "!"];

/**
 * `run:` の文字列を行と `;`・`&&`・`||`・`|`・`$(` で区切り、各コマンドの最初の語を返す。
 * 変数の代入と `if`・`then`・`else`・`fi`・`!` は読み飛ばし、`#` で始まる行は読まない。
 * 決まった形の `run:` だけを読む簡単な区切りで、シェルの構文を解かない（ヒアドキュメントと関数の定義は呼ぶ側が落とす）
 */
export function runCommandWords(run: string): string[] {
  return run
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .flatMap((line) => line.split(/&&|\|\||\||;|\$\(/))
    .flatMap((segment) => {
      const words = segment.trim().split(/\s+/).filter((word) => word !== "");
      const first = words.find((word) => !SHELL_KEYWORDS.includes(word) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
      return first === undefined ? [] : [first];
    });
}

/** 秘密を受ける手順の名前 */
const SECRET_STEP = "秘密の規則を重ねて探す";

/** ジョブの表示名に入れる 6 つの入力 */
const SCAN_INPUTS = ["pr_number", "head_sha", "base_sha", "merge_sha", "code_sha", "generation"];

/**
 * `leak-check-secret.yml` が設計の決定 4 の形を外れた所を、印（`<パス>#<印>`）で返す。
 * 印は箇条ごとに 1 つで、1 つの箇条だけを壊せば、その印だけが出る
 */
export function secretWorkflowViolations(workflow: LoadedWorkflow, _ci: LoadedWorkflow): string[] {
  const marks = new Set<string>();
  const doc = workflow.doc;
  const jobs = Object.entries(doc.jobs ?? {});
  const steps = jobs.flatMap(([, job]) => job?.steps ?? []);
  const runs = steps.filter((step) => step.name !== GITLEAKS_STEP).flatMap((step) => (typeof step.run === "string" ? [step.run] : []));
  const allRuns = jobs.flatMap(([, job]) => runsOf(job));
  const runText = runs.join("\n");

  if (JSON.stringify(triggerNames(doc)) !== JSON.stringify(ALLOWED_TRIGGERS.secret)) marks.add("on");

  if (jobs.some(([, job]) => job?.uses !== undefined)) marks.add("uses");
  for (const step of steps) {
    if (step.uses === undefined) continue;
    if (typeof step.uses !== "string" || !/^actions\/checkout@[0-9a-f]{40}$/.test(step.uses)) {
      marks.add("uses");
      continue;
    }
    const options = step.with ?? {};
    if (
      options.repository !== "devbasex/nd-factory" ||
      options.ref !== "${{ inputs.code_sha }}" ||
      options["persist-credentials"] !== false ||
      Object.hasOwn(options, "allow-unsafe-pr-checkout")
    ) {
      marks.add("checkout");
    }
  }
  if (!steps.some((step) => typeof step.uses === "string" && step.uses.startsWith("actions/checkout@"))) marks.add("checkout");

  const words = runs.flatMap((run) => runCommandWords(run));
  if (
    words.some((word) => !SECRET_WORKFLOW_COMMANDS.includes(word)) ||
    SECRET_WORKFLOW_FORBIDDEN_WORDS.some((word) => runText.includes(word)) ||
    runText.includes("<<") ||
    /\w+\s*\(\)\s*\{/.test(runText)
  ) {
    marks.add("run");
  }

  if (!isGitleaksInstalledOnce(steps)) marks.add("gitleaks-install");
  if (
    jobs.some(([, job]) => envNamesOf(job).some((name) => name.startsWith("GITLEAKS_"))) ||
    workflow.text.includes("github.com/gitleaks/gitleaks/releases")
  ) {
    marks.add("gitleaks-env");
  }

  if (allRuns.some((run) => /GITHUB_ENV|GITHUB_OUTPUT|GITHUB_PATH/.test(run))) marks.add("github-files");
  if (allRuns.some((run) => run.includes("${{ inputs."))) marks.add("run-inputs");

  if (jobs.some(([, job]) => hasConditions(job)) || steps.some((step) => hasConditions(step))) marks.add("conditions");

  if (!isReadOnly(doc.permissions) || jobs.some(([, job]) => job?.permissions !== undefined)) marks.add("permissions");

  const readsSecret = (env: Record<string, unknown> | null | undefined) => JSON.stringify(env ?? {}).includes("secrets.LEAK_CHECK_PATTERN");
  if (
    jobs.some(([, job]) => readsSecret(job?.env)) ||
    steps.some((step) => step.name !== SECRET_STEP && readsSecret(step.env)) ||
    !steps.some((step) => step.name === SECRET_STEP && readsSecret(step.env))
  ) {
    marks.add("secret-steps");
  }
  // 必須の指定は変数で決めず、常に 1 にする（秘密が空なら Pull Request の出所によらず落とす）
  const scanSteps = steps.filter((step) => step.name === SECRET_STEP);
  if (scanSteps.length !== 1 || scanSteps[0]?.env?.LEAK_CHECK_REQUIRE_PATTERN !== "1") marks.add("require");

  const names = jobs.map(([, job]) => (typeof job?.name === "string" ? job.name : ""));
  if (names.length !== 1 || SCAN_INPUTS.some((input) => !names[0]?.includes(`\${{ inputs.${input} }}`))) marks.add("name");

  // 分岐点は、表示名に入る base と head の SHA からだけ求める
  const mergeBases = runText.split("git merge-base").length - 1;
  const fromInputs = runText.split('git merge-base "$BASE_SHA" "$HEAD_SHA"').length - 1;
  if (mergeBases === 0 || mergeBases !== fromInputs) marks.add("fork-point");
  if (!runText.includes("git rev-list --parents")) marks.add("parents");

  const required = [
    /tools\/checks\/export-tree\.sh "\$MERGE_SHA" "\$RUNNER_TEMP\/merge-tree"/,
    /tools\/checks\/export-tree\.sh --history "\$fork_point" "\$HEAD_SHA" "\$RUNNER_TEMP\/history"/,
    /tools\/checks\/leak-scan-secret\.sh dir "\$RUNNER_TEMP\/merge-tree"/,
    /tools\/checks\/leak-scan-secret\.sh history "\$RUNNER_TEMP\/history"/,
    /tools\/checks\/leak-scan-secret\.sh git --range "\$fork_point\.\.\$HEAD_SHA"/,
  ];
  if (required.some((pattern) => !pattern.test(runText))) marks.add("scans");

  return [...marks].map((mark) => `${workflow.path}#${mark}`);
}

/**
 * 呼び出しのワークフローの見本が呼ぶ、公開のリポジトリの再利用できるワークフロー。`@` の後は 40 桁のコミットの SHA だけを許す。
 * `@main` のような名前は、同じ名前のタグを作れる人に、秘密を受けるワークフローを差し替えさせる（#159）
 */
const CALLER_USES = /^devbasex\/nd-factory\/\.github\/workflows\/leak-check-secret\.yml@([0-9a-f]{40})$/;

/** 呼び出しのワークフローの見本が設計の決定 4 の形を外れた所を、印（`<パス>#<印>`）で返す */
export function callerViolations(caller: LoadedWorkflow): string[] {
  const marks: string[] = [];
  const doc = caller.doc;
  const scan = doc.jobs?.scan;
  const generation = doc.jobs?.generation;
  if (JSON.stringify(triggerNames(doc)) !== JSON.stringify(ALLOWED_TRIGGERS.caller)) marks.push("on");
  const pinned = typeof scan?.uses === "string" ? CALLER_USES.exec(scan.uses)?.[1] : undefined;
  if (!pinned) marks.push("uses");
  if (Object.values(doc.jobs ?? {}).some((job) => job?.secrets === "inherit")) marks.push("secrets-inherit");
  else if (JSON.stringify(scan?.secrets) !== JSON.stringify({ LEAK_CHECK_PATTERN: "${{ secrets.LEAK_CHECK_PATTERN }}" })) {
    marks.push("secrets");
  }
  if (!needsOf(scan).includes("generation")) marks.push("needs");
  const generationText = JSON.stringify(generation ?? {});
  if (!generationText.includes("vars.LEAK_CHECK_GENERATION") || !generationText.includes("inputs.generation")) {
    marks.push("generation");
  }
  // 再利用できるワークフローは入力の code_sha のスクリプトを動かすので、秘密を渡す前に code_sha を呼ぶ先と同じ SHA に限る
  if (!pinned || !generationText.includes("inputs.code_sha") || !generationText.includes(`"PINNED_CODE_SHA":"${pinned}"`)) {
    marks.push("code-sha");
  }
  if (!isReadOnly(doc.permissions)) marks.push("permissions");
  marks.push(...reportViolations(doc.jobs?.report));
  return marks.map((mark) => `${caller.path}#${mark}`);
}

/**
 * 成功のステータスを付ける報告のジョブ（#198）が外れた所の印。探しと世代の確かめの両方が成功したときだけ動き（条件を付けない）、
 * 秘密の規則を受けず、付けるのは `leak-check-secret` の成功だけで、公開の側に失敗も当たりも返さない
 */
function reportViolations(report: Job | null | undefined): string[] {
  if (!report) return ["report"];
  const marks: string[] = [];
  const needs = needsOf(report);
  if (!needs.includes("scan") || !needs.includes("generation")) marks.push("report-needs");
  if (hasConditions(report) || (report.steps ?? []).some((step) => hasConditions(step))) marks.push("report-conditions");
  const text = JSON.stringify(report);
  if (text.includes("LEAK_CHECK_PATTERN") || report.secrets !== undefined) marks.push("report-secrets");
  const posts = text.match(/state=[a-z]+/g) ?? [];
  if (JSON.stringify(posts) !== JSON.stringify(["state=success"]) || !text.includes("context=leak-check-secret") || text.includes("target_url")) {
    marks.push("report-status");
  }
  if (report.permissions !== undefined) marks.push("report-permissions");
  return marks;
}

/** 報告のジョブが、秘密を受けて動くコードと設定の一覧の変更を見る正規表現（環境変数 `RULE_FILES`）を返す */
export function reportRuleFiles(caller: LoadedWorkflow): RegExp {
  const step = (caller.doc.jobs?.report?.steps ?? []).find((item) => typeof item.env?.RULE_FILES === "string");
  if (!step) throw new Error("報告のジョブに RULE_FILES が無い");
  return new RegExp(String(step.env?.RULE_FILES));
}

/** 起動の見本。非公開リポジトリへ呼び出しのワークフローと並べて写す（#198） */
export const DISPATCHER_PATH = join("docs", "operations", "leak-check-dispatch.yml");

/** 起動の見本が、秘密を受けずに同じリポジトリのブランチからの main 向けの Pull Request だけを起動する形を外れた所を返す */
export function dispatcherViolations(dispatcher: LoadedWorkflow, caller: LoadedWorkflow): string[] {
  const marks: string[] = [];
  const doc = dispatcher.doc;
  if (JSON.stringify(triggerNames(doc).sort()) !== JSON.stringify(["schedule", "workflow_dispatch"])) marks.push("on");
  if (!isReadOnly(doc.permissions)) marks.push("permissions");
  const jobs = Object.entries(doc.jobs ?? {});
  const [only] = jobs;
  if (jobs.length !== 1 || JSON.stringify(only?.[1]?.permissions) !== JSON.stringify({ actions: "write", contents: "read" })) {
    marks.push("job-permissions");
  }
  if (dispatcher.text.includes("secrets.")) marks.push("secrets");
  const text = JSON.stringify(doc.jobs ?? {});
  if (!text.includes("base=main") || !dispatcher.text.includes('select(.head.repo.full_name == \\"$repo\\")')) marks.push("select");
  const pinned = typeof caller.doc.jobs?.scan?.uses === "string" ? CALLER_USES.exec(caller.doc.jobs.scan.uses)?.[1] : undefined;
  if (!pinned || !text.includes(`"CODE_SHA":"${pinned}"`)) marks.push("code-sha");
  return marks.map((mark) => `${dispatcher.path}#${mark}`);
}

/** 起動した人で分ける条件の語。漏れの検査のワークフローと見本は持たない（#96 #101 の決定 2） */
const ACTOR_WORDS = ["github.actor", "github.triggering_actor", "dependabot"];

/** ワークフローの文字列に、起動した人で分ける条件の語がある所を `<パス>#<語>` で返す */
export function actorConditions(workflows: LoadedWorkflow[]): string[] {
  return workflows.flatMap((workflow) =>
    ACTOR_WORDS.filter((word) => workflow.text.includes(word)).map((word) => `${workflow.path}#${word}`),
  );
}

/** `secrets.LEAK_CHECK_PATTERN` を読むジョブを `<パス>#jobs.<鍵>` の形で返す */
export function patternSecretReaders(workflows: LoadedWorkflow[]): string[] {
  return workflows.flatMap((workflow) =>
    Object.entries(workflow.doc.jobs ?? {})
      .filter(([, job]) => JSON.stringify(job ?? {}).includes("secrets.LEAK_CHECK_PATTERN"))
      .map(([id]) => `${workflow.path}#jobs.${id}`),
  );
}

/** 語 `DOCKERHUB_` がある所を返す。手順は `<パス>#jobs.<鍵>.<手順の名前か run>`、手順の外（ジョブの env など）は `<パス>#jobs.<鍵>`、ジョブの外は `<パス>#` */
export function dockerHubSecretReaders(workflows: LoadedWorkflow[]): string[] {
  const has = (value: unknown) => JSON.stringify(value ?? {}).includes("DOCKERHUB_");
  return workflows.flatMap(({ path, doc: { jobs, ...top } }) => [
    ...(has(top) ? [`${path}#`] : []),
    ...Object.entries(jobs ?? {}).flatMap(([id, job]) => {
      const { steps, ...rest } = job ?? {};
      const readers = (steps ?? []).filter(has).map((step) => `${path}#jobs.${id}.${String(step.name ?? step.run ?? step.uses)}`);
      return has(rest) ? [`${path}#jobs.${id}`, ...readers] : readers;
    }),
  ]);
}

/** ワークフローの間で重なるジョブの名前 */
function duplicatedJobs(workflows: LoadedWorkflow[]): string[] {
  const names = workflows.flatMap((workflow) => jobNames(workflow.doc));
  return [...new Set(names.filter((name, index) => names.indexOf(name) !== index))];
}

// 作り物のワークフロー。テストの中で組み、一時の木に置く
const CHECK_WORKFLOW = [
  "name: ci",
  "on:",
  "  push:",
  "    branches: [main]",
  "  pull_request:",
  "permissions:",
  "  contents: read",
  "jobs:",
  "  check:",
  "    runs-on: ubuntu-24.04",
  "    steps:",
  "      - run: npm run check",
  "",
].join("\n");

const NIGHTLY_WORKFLOW = [
  "name: nightly",
  "on:",
  "  schedule:",
  "    - cron: '0 0 * * *'",
  "permissions:",
  "  contents: read",
  "jobs:",
  "  nightly:",
  "    runs-on: ubuntu-24.04",
  "    steps:",
  "      - run: npm run check",
  "",
].join("\n");

const roots: string[] = [];

/** 渡したワークフローを `.github/workflows/` に置いた一時の木を作る */
function makeTree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "ci-definition-"));
  roots.push(root);
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root, ".github", "workflows", name), body);
  return root;
}

function docOf(text: string): Workflow {
  const root = makeTree({ "w.yml": text });
  const [workflow] = loadWorkflows(root);
  if (!workflow) throw new Error("ワークフローを読めない");
  return workflow.doc;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("loadWorkflows・triggersPullRequest・jobNames", () => {
  it("2 つのワークフローを読み、Pull Request で起動するものを選ぶ", () => {
    const root = makeTree({ "ci.yml": CHECK_WORKFLOW, "nightly.yaml": NIGHTLY_WORKFLOW, "README.md": "x\n" });
    const workflows = loadWorkflows(root);
    expect(workflows.map((workflow) => workflow.path)).toEqual([
      join(".github", "workflows", "ci.yml"),
      join(".github", "workflows", "nightly.yaml"),
    ]);
    expect(workflows.map((workflow) => triggersPullRequest(workflow.doc))).toEqual([true, false]);
    expect(pullRequestChecks(workflows)).toEqual(["check"]);
    expect(workflows[0]?.text).toBe(CHECK_WORKFLOW);
  });

  it("鍵 on は真偽値でなく文字列の鍵で取れる", () => {
    const doc = docOf(CHECK_WORKFLOW);
    expect(Object.keys(doc)).toContain("on");
    expect(Object.keys(doc)).not.toContain("true");
  });

  it.each([
    ["on: pull_request", "on: pull_request\n"],
    ["on: [pull_request]", "on: [push, pull_request]\n"],
    ["on: の下の鍵", "on:\n  pull_request:\n    branches: [main]\n"],
  ])("%s の書き方で Pull Request の起動と読む", (_label, on) => {
    expect(triggersPullRequest(docOf(`${on}jobs:\n  a:\n    runs-on: ubuntu-24.04\n`))).toBe(true);
  });

  it.each([
    ["文字列", "on: push\n"],
    ["配列", "on: [push]\n"],
    ["鍵", "on:\n  pull_request_target:\n"],
  ])("pull_request を持たない %s は起動と読まない", (_label, on) => {
    expect(triggersPullRequest(docOf(`${on}jobs:\n  a:\n    runs-on: ubuntu-24.04\n`))).toBe(false);
  });

  it("jobs の鍵の名前を返し、jobs が無ければ空", () => {
    expect(jobNames(docOf(CHECK_WORKFLOW))).toEqual(["check"]);
    expect(jobNames(docOf("on: push\n"))).toEqual([]);
  });

  it("報告するチェックの名前は、name があればその値、無ければ jobs の鍵", () => {
    expect(checkNames(docOf(CHECK_WORKFLOW))).toEqual(["check"]);
    const renamed = CHECK_WORKFLOW.replace("  check:\n", "  check:\n    name: CDK synth\n");
    expect(jobNames(docOf(renamed))).toEqual(["check"]);
    expect(checkNames(docOf(renamed))).toEqual(["CDK synth"]);
  });

  it("鍵と同じ name は鍵のまま報告する", () => {
    const same = CHECK_WORKFLOW.replace("  check:\n", "  check:\n    name: check\n");
    expect(checkNames(docOf(same))).toEqual(["check"]);
  });

  it("行列のジョブは宣言の名前と合わない名前で報告する", () => {
    const matrix = CHECK_WORKFLOW.replace("    runs-on:", "    strategy:\n      matrix:\n        node: [22, 24]\n    runs-on:");
    expect(checkNames(docOf(matrix))).not.toContain("check");
  });

  it("name を上書きしたジョブは、鍵が必須のチェックの宣言と同じでも、宣言と合わない", () => {
    const renamed = CHECK_WORKFLOW.replace("  check:\n", "  check:\n    name: CDK synth\n");
    const root = makeTree({ "ci.yml": renamed });
    expect(new Set(pullRequestChecks(loadWorkflows(root)))).not.toEqual(new Set(["check"]));
  });

  it("解けない YAML で失敗する", () => {
    const root = makeTree({ "ci.yml": CHECK_WORKFLOW, "broken.yml": "on: [pull_request\njobs:\n" });
    expect(() => loadWorkflows(root)).toThrow();
  });

  it("鍵と値の組でないワークフローで失敗する", () => {
    const root = makeTree({ "list.yml": "- a\n- b\n" });
    expect(() => loadWorkflows(root)).toThrow("鍵と値の組でない");
  });

  it("2 つ目のワークフローにだけ資格情報の語を足すと、そのワークフローで当たる", () => {
    const added = `${NIGHTLY_WORKFLOW}      - uses: aws-actions/configure-aws-credentials@v4\n`;
    const root = makeTree({ "ci.yml": CHECK_WORKFLOW, "nightly.yml": added });
    const hits = loadWorkflows(root).map((workflow) => [workflow.path, credentialWords(workflow.text)]);
    expect(hits).toEqual([
      [join(".github", "workflows", "ci.yml"), []],
      [join(".github", "workflows", "nightly.yml"), ["configure-aws-credentials"]],
    ]);
  });

  it("2 つ目のワークフローにだけ id-token: write を足すと、語と権限の両方で当たる", () => {
    const added = NIGHTLY_WORKFLOW.replace("  contents: read\n", "  contents: read\n  id-token: write\n");
    const root = makeTree({ "ci.yml": CHECK_WORKFLOW, "nightly.yml": added });
    const [first, second] = loadWorkflows(root);
    if (!first || !second) throw new Error("ワークフローを 2 つ読めない");
    expect(credentialWords(first.text)).toEqual([]);
    expect(credentialWords(second.text)).toEqual(["id-token: write"]);
    expect(permissionViolations(second.doc)).toEqual(["workflow"]);
  });

  it("ジョブの名前がワークフローの間で重なると当たる", () => {
    const other = CHECK_WORKFLOW.replace("name: ci", "name: other");
    const root = makeTree({ "ci.yml": CHECK_WORKFLOW, "other.yml": other });
    expect(duplicatedJobs(loadWorkflows(root))).toEqual(["check"]);
  });
});

describe("permissionBlocks", () => {
  it("最上位とジョブの permissions を場所と値の組で返す", () => {
    const text = CHECK_WORKFLOW.replace("    runs-on:", "    permissions:\n      contents: read\n    runs-on:");
    expect(permissionBlocks(docOf(text))).toEqual([
      { scope: "workflow", value: { contents: "read" } },
      { scope: "jobs.check", value: { contents: "read" } },
    ]);
  });

  it("ジョブの permissions: { contents: read } は通る", () => {
    const text = CHECK_WORKFLOW.replace("    runs-on:", "    permissions: { contents: read }\n    runs-on:");
    expect(permissionViolations(docOf(text))).toEqual([]);
  });

  it("ジョブに pull-requests: write を足すと場所つきで当たる", () => {
    const text = CHECK_WORKFLOW.replace(
      "    runs-on:",
      "    permissions:\n      contents: read\n      pull-requests: write\n    runs-on:",
    );
    expect(permissionViolations(docOf(text))).toEqual(["jobs.check"]);
  });

  it("ジョブに write-all を足すと場所つきで当たる", () => {
    const text = CHECK_WORKFLOW.replace("    runs-on:", "    permissions: write-all\n    runs-on:");
    expect(permissionViolations(docOf(text))).toEqual(["jobs.check"]);
  });

  it("最上位の permissions が無いと当たる", () => {
    expect(permissionViolations(docOf(CHECK_WORKFLOW.replace("permissions:\n  contents: read\n", "")))).toEqual([
      "workflow",
    ]);
  });
});

const CI_PATH = join(".github", "workflows", "ci.yml");
const LEAK_PUSH_PATH = join(".github", "workflows", "leak-check-push.yml");

/** `base` の文字列を順に置き換えて読み直した作り物を返す。置き換える元が無ければ失敗する */
function replacedWorkflow(base: LoadedWorkflow, ...replacements: [string | RegExp, string][]): LoadedWorkflow {
  let text = base.text;
  for (const [from, to] of replacements) {
    const next = text.replace(from, to);
    if (next === text) throw new Error(`置き換える元が ${base.path} に無い: ${String(from)}`);
    text = next;
  }
  return { ...base, text, doc: docOf(text) };
}

/** 実際の `ci.yml` の文字列を置き換えた作り物を読む。置き換える元が無ければ失敗する */
function ciWith(...replacements: [string | RegExp, string][]): LoadedWorkflow {
  const text = readFileSync(join(ROOT, CI_PATH), "utf8");
  return replacedWorkflow({ path: CI_PATH, text, doc: {} as Workflow }, ...replacements);
}

/** ジョブ `job` の中で最初に出る `from` を `to` に置き換える組（同じ行を持つほかのジョブに当てない） */
function inJob(job: string, from: string, to: string): [RegExp, string] {
  return [new RegExp(`(\\n {2}${job}:\\n(?: {4}.*\\n|\\n)*?(?: {4}.*?)?)${from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), `$1${to.replaceAll("$", "$$$$")}`];
}

/** 実際の `leak-check-push.yml` の文字列を置き換えた作り物を読む。置き換える元が無ければ失敗する */
function pushWith(...replacements: [string | RegExp, string][]): LoadedWorkflow {
  const text = readFileSync(join(ROOT, LEAK_PUSH_PATH), "utf8");
  return replacedWorkflow({ path: LEAK_PUSH_PATH, text, doc: {} as Workflow }, ...replacements);
}

describe("triggerNames・triggerViolations", () => {
  it.each([
    ["文字列", "on: push\n", ["push"]],
    ["配列", "on: [push, pull_request]\n", ["push", "pull_request"]],
    ["鍵", "on:\n  push:\n  pull_request:\n", ["push", "pull_request"]],
    ["無い", "name: x\n", []],
  ])("%s の書き方で起動の名前を返す", (_label, text, expected) => {
    expect(triggerNames(docOf(`${text}jobs:\n  a:\n    runs-on: ubuntu-24.04\n`))).toEqual(expected);
  });

  const real = () => ({ workflows: loadWorkflows(ROOT), caller: loadWorkflowFile(ROOT, CALLER_PATH) });

  it.each([
    ["leak-check-secret.yml に pull_request_target を足す", SECRET_WORKFLOW_PATH, "pull_request_target"],
    ["leak-check-secret.yml に workflow_run を足す", SECRET_WORKFLOW_PATH, "workflow_run"],
    ["ci.yml に pull_request_target を足す", join(".github", "workflows", "ci.yml"), "pull_request_target"],
  ])("%s と当たる", (_label, path, trigger) => {
    const { workflows, caller } = real();
    const changed = workflows.map((workflow) =>
      workflow.path === path ? replacedWorkflow(workflow, ["\non:\n", `\non:\n  ${trigger}:\n`]) : workflow,
    );
    expect(triggerViolations(changed, caller)).toEqual([`${path}#on.${trigger}`]);
  });

  it("見本に push を足すと当たる", () => {
    const { workflows, caller } = real();
    expect(triggerViolations(workflows, replacedWorkflow(caller, ["\non:\n", "\non:\n  push:\n"]))).toEqual([`${CALLER_PATH}#on.push`]);
  });
});

describe("runCommandWords", () => {
  it.each([
    ["a && b | c", ["a", "b", "c"]],
    ['x="$(git rev-parse y)"', ["git"]],
    ["if [[ -n \"$x\" ]]; then\n  echo a\nfi", ["[[", "echo"]],
    ["if ! git fetch origin; then exit 1; fi", ["git", "exit"]],
    ["# 注\nstatus=0\ntools/checks/export-tree.sh a b || status=1", ["tools/checks/export-tree.sh"]],
  ])("%s の最初の語を返す", (run, expected) => {
    expect(runCommandWords(run)).toEqual(expected);
  });
});

describe("secretWorkflowViolations・callerViolations", () => {
  const secret = () => loadWorkflowFile(ROOT, SECRET_WORKFLOW_PATH);
  const ci = () => loadWorkflowFile(ROOT, CI_PATH);
  const SCAN_STEP = "      - name: 秘密の規則を重ねて探す\n";

  it.each<[string, string | RegExp, string, string]>([
    ["ref を head にする", "ref: ${{ inputs.code_sha }}", "ref: ${{ inputs.head_sha }}", "checkout"],
    ["allow-unsafe-pr-checkout を渡す", "          persist-credentials: false\n", "          persist-credentials: false\n          allow-unsafe-pr-checkout: true\n", "checkout"],
    ["npm ci を足す", SCAN_STEP, `      - run: npm ci\n${SCAN_STEP}`, "run"],
    ["actions/setup-node を足す", SCAN_STEP, `      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0\n${SCAN_STEP}`, "uses"],
    ["run: に ${{ inputs.head_sha }} を書く", 'tools/checks/leak-scan-secret.sh dir "$RUNNER_TEMP/merge-tree"', 'echo "${{ inputs.head_sha }}"\n          tools/checks/leak-scan-secret.sh dir "$RUNNER_TEMP/merge-tree"', "run-inputs"],
    ["continue-on-error: true を足す", SCAN_STEP, `${SCAN_STEP}        continue-on-error: true\n`, "conditions"],
    ["表示名から head の SHA を外す", " head ${{ inputs.head_sha }}", "", "name"],
    ["親の確かめを外す", 'git rev-list --parents -n 1 "$MERGE_SHA"', 'git rev-parse "$MERGE_SHA"', "parents"],
    ["分岐点を別の値から求める", 'fork_point="$(git merge-base "$BASE_SHA" "$HEAD_SHA")"\n          tools/checks/leak-scan-secret.sh', 'fork_point="$(git merge-base "$MERGE_SHA" "$HEAD_SHA")"\n          tools/checks/leak-scan-secret.sh', "fork-point"],
    ["export-tree.sh --history の呼び出しを外す", /\n {10}tools\/checks\/export-tree\.sh --history [^\n]*/, "", "scans"],
    ["履歴の history の探しを外す", /\n {10}tools\/checks\/leak-scan-secret\.sh history [^\n]*/, "", "scans"],
    ["git archive を使う", 'tools/checks/export-tree.sh "$MERGE_SHA" "$RUNNER_TEMP/merge-tree"', 'git archive "$MERGE_SHA" -o "$RUNNER_TEMP/merge.tar"\n          tools/checks/export-tree.sh "$MERGE_SHA" "$RUNNER_TEMP/merge-tree"', "run"],
    ["--details を足す", 'tools/checks/leak-scan-secret.sh dir "$RUNNER_TEMP/merge-tree"', 'tools/checks/leak-scan-secret.sh dir "$RUNNER_TEMP/merge-tree" --details', "run"],
    ["GITHUB_OUTPUT に書く", 'tools/checks/leak-scan-secret.sh dir "$RUNNER_TEMP/merge-tree"', 'echo "fork_point=$fork_point" >>"$GITHUB_OUTPUT"\n          tools/checks/leak-scan-secret.sh dir "$RUNNER_TEMP/merge-tree"', "github-files"],
    ["pull-requests: write を足す", "permissions:\n  contents: read\n", "permissions:\n  contents: read\n  pull-requests: write\n", "permissions"],
    ["ジョブの env に GITLEAKS_VERSION を足す", "    timeout-minutes: 20\n", "    timeout-minutes: 20\n    env:\n      GITLEAKS_VERSION: 8.30.1\n", "gitleaks-env"],
    ["gitleaks を置く手順に curl を直に書く", 'run: tools/checks/install-gitleaks.sh "$RUNNER_TEMP/gitleaks"', "run: curl -fsSL -o g.tar.gz https://example.com/g.tar.gz", "gitleaks-install"],
    ["秘密をほかの手順でも受ける", "      - name: マージコミットの木と履歴の項目を取り出す\n        env:\n", "      - name: マージコミットの木と履歴の項目を取り出す\n        env:\n          LEAK_CHECK_PATTERN: ${{ secrets.LEAK_CHECK_PATTERN }}\n", "secret-steps"],
    ["pull_request_target を足す", "\non:\n", "\non:\n  pull_request_target:\n", "on"],
    ["必須の指定を変数にする", 'LEAK_CHECK_REQUIRE_PATTERN: "1"', "LEAK_CHECK_REQUIRE_PATTERN: ${{ vars.LEAK_CHECK_REQUIRE_PATTERN }}", "require"],
  ])("%s と、その印だけが出る", (_label, from, to, mark) => {
    expect(secretWorkflowViolations(replacedWorkflow(secret(), [from, to]), ci())).toEqual([`${SECRET_WORKFLOW_PATH}#${mark}`]);
  });

  const caller = () => loadWorkflowFile(ROOT, CALLER_PATH);
  it.each<[string, string | RegExp, string, string]>([
    ["secrets: inherit を使う", / {4}secrets:\n {6}LEAK_CHECK_PATTERN: .*\n/, "    secrets: inherit\n", "secrets-inherit"],
    ["@main で呼ぶ", /leak-check-secret\.yml@[0-9a-f]{40}/, "leak-check-secret.yml@main", "uses"],
    ["タグの名前で呼ぶ", /leak-check-secret\.yml@[0-9a-f]{40}/, "leak-check-secret.yml@v1.0.0", "uses"],
    ["短い SHA で呼ぶ", /(leak-check-secret\.yml@[0-9a-f]{7})[0-9a-f]{33}/, "$1", "uses"],
    ["呼ぶ先と世代の確かめで SHA が違う", /(leak-check-secret\.yml@)[0-9a-f]{40}/, `$1${"a".repeat(40)}`, "code-sha"],
    ["code_sha を固定の SHA と照らさない", "          INPUT_CODE_SHA: ${{ inputs.code_sha }}\n", "", "code-sha"],
    ["世代の確かめを外す", "    needs: generation\n", "", "needs"],
    ["世代の変数を読まない", "${{ vars.LEAK_CHECK_GENERATION }}", "1", "generation"],
    ["報告を探しの成功に結ばない", "    needs: [generation, scan]\n", "    needs: [generation]\n", "report-needs"],
    ["報告を失敗でも動かす", "    needs: [generation, scan]\n", "    needs: [generation, scan]\n    if: ${{ always() }}\n", "report-conditions"],
    ["報告に秘密の規則を渡す", "          GH_TOKEN: ${{ steps.token.outputs.token }}\n", "          GH_TOKEN: ${{ steps.token.outputs.token }}\n          LEAK_CHECK_PATTERN: ${{ secrets.LEAK_CHECK_PATTERN }}\n", "report-secrets"],
    ["失敗のステータスを付ける", "-f state=success", "-f state=failure", "report-status"],
    ["ステータスに実行の場所を付ける", "-f state=success", "-f state=success -f target_url=x", "report-status"],
    ["報告に GITHUB_TOKEN の権限を足す", "    needs: [generation, scan]\n", "    needs: [generation, scan]\n    permissions:\n      statuses: write\n", "report-permissions"],
  ])("見本で %s と当たる", (_label, from, to, mark) => {
    expect(callerViolations(replacedWorkflow(caller(), [from, to]))).toContain(`${CALLER_PATH}#${mark}`);
  });

  it("報告のジョブが無ければ report と当たる", () => {
    expect(callerViolations(replacedWorkflow(caller(), [/\n {2}report:\n[\s\S]*$/, "\n"]))).toContain(`${CALLER_PATH}#report`);
  });

  it("報告のジョブの RULE_FILES は、秘密を受けて動くコードと設定の一覧のパスに当たり、ほかに当たらない", () => {
    const rule = reportRuleFiles(caller());
    const listed = [
      ".github/workflows/leak-check-secret.yml",
      "tools/checks/export-tree.sh",
      "tools/checks/leak-scan-secret.sh",
      "tools/checks/leak-scan.sh",
      "tools/checks/install-gitleaks.sh",
      "tools/checks/leak_scan/scan.py",
      "tools/checks/leak_scan/sub/new.py",
      ".gitleaks.toml",
      "tools/checks/gitleaks-default.toml",
    ];
    const others = [".github/workflows/ci.yml", "tools/checks/staged-leak-scan.sh", "docs/operations/leak-check-caller.yml", "x/.gitleaks.toml", "tools/checks/leak_scan"];
    expect(listed.filter((path) => !rule.test(path))).toEqual([]);
    expect(others.filter((path) => rule.test(path))).toEqual([]);
  });

  const dispatcher = () => loadWorkflowFile(ROOT, DISPATCHER_PATH);
  it.each<[string, string | RegExp, string, string]>([
    ["pull_request_target を足す", "\non:\n", "\non:\n  pull_request_target:\n", "on"],
    ["秘密を受ける", "          GH_TOKEN: ${{ github.token }}\n", "          GH_TOKEN: ${{ github.token }}\n          P: ${{ secrets.LEAK_CHECK_PATTERN }}\n", "secrets"],
    ["fork の Pull Request も起動する", ' | select(.head.repo.full_name == \\"$repo\\")', "", "select"],
    ["main 以外へ向けた Pull Request も起動する", "&base=main", "", "select"],
    ["呼び出しの見本と違う SHA を渡す", /CODE_SHA: "[0-9a-f]{40}"/, `CODE_SHA: "${"a".repeat(40)}"`, "code-sha"],
    ["ジョブに書き込みの権限を足す", "      actions: write\n", "      actions: write\n      statuses: write\n", "job-permissions"],
  ])("起動の見本で %s と当たる", (_label, from, to, mark) => {
    expect(dispatcherViolations(replacedWorkflow(dispatcher(), [from, to]), caller())).toEqual([`${DISPATCHER_PATH}#${mark}`]);
  });
});

describe("leakJobViolations・patternSecretReaders・actorConditions", () => {
  it.each<[string, [string | RegExp, string][], string[]]>([
    [
      "leak-check に GITLEAKS_SHA256 を戻す",
      [["    if: github.event_name == 'pull_request'\n", "    if: github.event_name == 'pull_request'\n    env:\n      GITLEAKS_SHA256: x\n"]],
      ["jobs.leak-check#gitleaks-env"],
    ],
    [
      "leak-check-push に GITLEAKS_VERSION を戻す",
      [["    environment: leak-scan\n", "    environment: leak-scan\n    env:\n      GITLEAKS_VERSION: 8.30.1\n"]],
      ["jobs.leak-check-push#gitleaks-env"],
    ],
    [
      "leak-check の gitleaks を置く手順に curl を直に書く",
      [[/( {2}leak-check:[\s\S]*?run: )tools\/checks\/install-gitleaks\.sh "\$RUNNER_TEMP\/gitleaks"/, "$1curl -fsSL -o g.tar.gz https://example.com/g.tar.gz"]],
      ["jobs.leak-check#gitleaks-install"],
    ],
    [
      "leak-check に秘密を戻す",
      [["          BASE_SHA: ${{ github.event.pull_request.base.sha }}\n", "          LEAK_CHECK_PATTERN: ${{ secrets.LEAK_CHECK_PATTERN }}\n          BASE_SHA: ${{ github.event.pull_request.base.sha }}\n"]],
      ["jobs.leak-check#secrets"],
    ],
    [
      "leak-check に環境を戻す",
      [["    if: github.event_name == 'pull_request'\n", "    if: github.event_name == 'pull_request'\n    environment: leak-scan\n"]],
      ["jobs.leak-check#environment"],
    ],
    [
      "leak-check を push でも動かす",
      [["    if: github.event_name == 'pull_request'\n", ""]],
      ["jobs.leak-check#if"],
    ],
    [
      "leak-check-push から環境を外す",
      [["    environment: leak-scan\n", ""]],
      ["jobs.leak-check-push#environment"],
    ],
    [
      "leak-check-push から dir の呼び出しを外す",
      [["tools/checks/leak-scan-secret.sh dir --count-only", "true"]],
      ["jobs.leak-check-push#scan-dir"],
    ],
    [
      "leak-check-push に --range を渡す",
      [["tools/checks/leak-scan-secret.sh git --count-only", 'tools/checks/leak-scan-secret.sh git --count-only --range "$BEFORE..HEAD"']],
      ["jobs.leak-check-push#range"],
    ],
    [
      "leak-check-push に --details を渡す",
      [["tools/checks/leak-scan-secret.sh git --count-only", "tools/checks/leak-scan-secret.sh git --details"]],
      ["jobs.leak-check-push#scan-git", "jobs#details"],
    ],
    [
      "leak-check に --paths を渡す",
      [["tools/checks/leak-scan.sh dir .gitleaks.toml", "tools/checks/leak-scan.sh dir .gitleaks.toml --paths"]],
      ["jobs#details"],
    ],
    [
      "leak-check-push が必須の変数を受けない",
      [[/ {10}LEAK_CHECK_REQUIRE_PATTERN: .*\n/, ""]],
      ["jobs.leak-check-push#require"],
    ],
  ])("%s と当たる", (label, replacements, expected) => {
    // leak-check-push の作り物は leak-check-push.yml を、ほかは ci.yml を置き換える
    const onPush = label.startsWith("leak-check-push");
    const ci = onPush ? loadWorkflowFile(ROOT, CI_PATH) : ciWith(...replacements);
    const push = onPush ? pushWith(...replacements) : loadWorkflowFile(ROOT, LEAK_PUSH_PATH);
    expect(leakJobViolations(ci, push)).toEqual(expected);
  });

  it("leak-check で秘密を読むと、秘密を読むジョブに leak-check が加わる", () => {
    const ci = ciWith([
      "          BASE_SHA: ${{ github.event.pull_request.base.sha }}\n",
      "          LEAK_CHECK_PATTERN: ${{ secrets.LEAK_CHECK_PATTERN }}\n          BASE_SHA: ${{ github.event.pull_request.base.sha }}\n",
    ]);
    const others = loadWorkflows(ROOT).filter((workflow) => workflow.path !== CI_PATH);
    expect(patternSecretReaders([ci, ...others]).sort()).toEqual(
      [`${CI_PATH}#jobs.leak-check`, ...patternSecretReaders(others)].sort(),
    );
  });

  it("起動した人で分ける条件を足すと当たる", () => {
    const ci = ciWith(["    if: github.event_name == 'pull_request'\n", "    if: github.event_name == 'pull_request' && github.actor != 'dependabot[bot]'\n"]);
    expect(actorConditions([ci])).toEqual([`${CI_PATH}#github.actor`, `${CI_PATH}#dependabot`]);
  });

  it("Pull Request で起動するワークフローの leak-check-push は必須のチェックに数えず、ほかの Pull Request のジョブは数える", () => {
    const root = makeTree({
      "ci.yml": CHECK_WORKFLOW.replace(
        "      - run: npm run check\n",
        "      - run: npm run check\n  leak-check-push:\n    if: github.event_name == 'push'\n    runs-on: ubuntu-24.04\n    steps:\n      - run: x\n  extra:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: x\n",
      ),
    });
    expect(pullRequestChecks(loadWorkflows(root))).toEqual(["check", "extra"]);
  });
});

describe("e2e のシャードとまとめのジョブ・concurrency", () => {
  const ci = () => loadWorkflowFile(ROOT, CI_PATH);
  const MATRIX = "      matrix:\n        shard: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]\n";
  const GATE_NEEDS_LINE = "    needs: [e2e-scope, e2e-shard]\n";
  const GATE_IF_LINE = "    if: ${{ always() && needs.e2e-scope.outputs.e2e != 'false' && needs.e2e-scope.result != 'skipped' }}\n";
  const SHARD_IF_LINE = "    if: ${{ !cancelled() && needs.e2e-scope.outputs.e2e == 'true' }}\n";
  const SHARD_MATRIX_WORKFLOW = [
    "on: pull_request",
    "jobs:",
    "  shard:",
    "    runs-on: ubuntu-24.04",
    "    strategy:",
    "      matrix:",
    "        n: [1, 2]",
    "    steps:",
    "      - run: x",
    "",
  ];

  it("needsOf は文字列・配列を並びにそろえ、無ければ空", () => {
    expect(needsOf({ needs: "a" })).toEqual(["a"]);
    expect(needsOf({ needs: ["a", "b"] })).toEqual(["a", "b"]);
    expect(needsOf({})).toEqual([]);
    expect(needsOf(null)).toEqual([]);
    expect(needsOf(undefined)).toEqual([]);
  });

  it("shardGroups は ci.yml の単体テストと e2e の 2 組を返し、matrix の無いワークフローは空", () => {
    expect(shardGroups(ci().doc)).toEqual([
      { shard: "check-test", gate: "check" },
      { shard: "e2e-shard", gate: "e2e" },
    ]);
    expect(shardGroups(docOf(CHECK_WORKFLOW))).toEqual([]);
  });

  it("shardGroups は、つなぐジョブが 0 か 2 つの matrix のジョブを返さない", () => {
    const alone = docOf(SHARD_MATRIX_WORKFLOW.join("\n"));
    expect(shardGroups(alone)).toEqual([]);
    const two = docOf(
      [...SHARD_MATRIX_WORKFLOW, "  a:", "    needs: shard", "    runs-on: ubuntu-24.04", "    steps:", "      - run: x", "  b:", "    needs: [shard]", "    runs-on: ubuntu-24.04", "    steps:", "      - run: x", ""].join("\n"),
    );
    expect(shardGroups(two)).toEqual([]);
  });

  it.each([
    ["今のまま", []],
    ["shard を 2 つにする", [[MATRIX, "      matrix:\n        shard: [1, 2]\n"]]],
    ["shard を 15 にする", [[MATRIX, "      matrix:\n        shard: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]\n"]]],
  ] as [string, [string, string][]][])("%s でも、まとめのジョブの組の違反も e2e の組の違反も無い", (_label, replacements) => {
    const changed = replacements.length === 0 ? ci() : ciWith(...replacements);
    expect(shardGroupViolations(changed)).toEqual([]);
    expect(e2eGateViolations(changed)).toEqual([]);
    expect(shardGroupViolations({ path: "x.yml", text: CHECK_WORKFLOW, doc: docOf(CHECK_WORKFLOW) })).toEqual([]);
  });

  it.each<[string, [string | RegExp, string][], string[]]>([
    ["まとめのジョブの if を消す", [[GATE_IF_LINE, ""]], ["jobs.e2e#if"]],
    ["まとめのジョブの if を !cancelled() にする", [[GATE_IF_LINE, "    if: ${{ !cancelled() && needs.e2e-scope.outputs.e2e != 'false' }}\n"]], ["jobs.e2e#if"]],
    ["まとめのジョブを出力が true でないときに飛ばす（e2e-scope が落ちると e2e が飛んで通る）", [[GATE_IF_LINE, "    if: ${{ always() && needs.e2e-scope.outputs.e2e == 'true' }}\n"]], ["jobs.e2e#if"]],
    [
      "判定を 2 番目の手順にする",
      [inJob("e2e", "      - name: シャードの結果を判定する\n", "      - run: echo\n      - name: シャードの結果を判定する\n")],
      ["jobs.e2e#judge"],
    ],
    ["SHARD_RESULT を別のジョブの結果にする", [["SHARD_RESULT: ${{ needs.e2e-shard.result }}", "SHARD_RESULT: ${{ needs.e2e.result }}"]], ["jobs.e2e#judge"]],
    [
      "取り込みの手順に if を付ける",
      [["      - name: シャードの成果物を取り込む\n", "      - name: シャードの成果物を取り込む\n        if: success()\n"]],
      ["jobs.e2e#conditions"],
    ],
    [
      "突き合わせの手順に continue-on-error を付ける",
      [["      - name: 実行した件数を突き合わせる\n", "      - name: 実行した件数を突き合わせる\n        continue-on-error: true\n"]],
      ["jobs.e2e#conditions"],
    ],
    ["まとめのジョブに continue-on-error を付ける", [[GATE_NEEDS_LINE, `${GATE_NEEDS_LINE}    continue-on-error: true\n`]], ["jobs.e2e#conditions"]],
    ["fail-fast を消す", [inJob("e2e-shard", "      fail-fast: false\n", "")], ["jobs.e2e-shard#fail-fast"]],
    ["fail-fast を true にする", [inJob("e2e-shard", "      fail-fast: false\n", "      fail-fast: true\n")], ["jobs.e2e-shard#fail-fast"]],
    ["シャードに continue-on-error を付ける", [[/( {2}e2e-shard:\n)/, "$1    continue-on-error: true\n"]], ["jobs.e2e-shard#continue-on-error"]],
    ["まとめのジョブの needs にほかのジョブを足す", [[GATE_NEEDS_LINE, "    needs: [e2e-scope, e2e-shard, synth]\n"]], ["jobs.e2e#needs"]],
    ["まとめのジョブの needs を、シャードの needs を除いてシャードだけにする", [[GATE_NEEDS_LINE, "    needs: [e2e-shard]\n"]], ["jobs.e2e#needs"]],
    ["check が静的な検査の結果を判定しない", [["          STATIC_RESULT: ${{ needs.check-static.result }}\n", ""]], ["jobs.check#needs"]],
    ["check が静的な検査を待たない", [["    needs: [schedule-scope, check-static, check-test]\n", "    needs: [schedule-scope, check-test]\n"]], ["jobs.check#needs"]],
    ["check を分けたジョブの失敗で飛ばす（飛ばしたジョブは成功と数えられる）", [inJob("check", "always()", "success()")], ["jobs.check#if"]],
  ])("%s と、その印だけが出る（まとめのジョブの組）", (_label, replacements, expected) => {
    expect(shardGroupViolations(ciWith(...replacements))).toEqual(expected);
  });

  it.each<[string, [string | RegExp, string][], string[]]>([
    ["総数を 3 と書く", [inJob("e2e-shard", "SHARD_TOTAL: ${{ strategy.job-total }}", "SHARD_TOTAL: 3")], ["jobs.e2e-shard#total"]],
    ["表示の速さの e2e を外す", [["npm run e2e:speed", "npm run other"]], ["jobs.e2e-shard#speed"]],
    ["表示の速さの e2e に条件を付ける", [["      - name: 表示の速さの e2e", "      - if: ${{ matrix.shard == 4 }}\n        name: 表示の速さの e2e"]], ["jobs.e2e-shard#speed"]],
    ["突き合わせの手順を外す", [["executed-tests-cli.ts", "other-cli.ts"]], ["jobs.e2e#executed"]],
    ["集める手順の --all を外す", [["merge-timings-cli.ts --all --ci-run", "merge-timings-cli.ts --ci-run"]], ["jobs.e2e#timings"]],
    ["集める手順を外す", [["merge-timings-cli.ts", "other-timings-cli.ts"]], ["jobs.e2e#timings"]],
    ["まとめのジョブの needs を外す", [[GATE_NEEDS_LINE, ""]], ["jobs.e2e#needs"]],
    ["シャードの if を消す（文書だけでも e2e を打つ）", [[SHARD_IF_LINE, ""]], ["jobs.e2e-shard#scope"]],
    ["シャードを出力が false でないときに動かす", [[SHARD_IF_LINE, "    if: ${{ !cancelled() && needs.e2e-scope.outputs.e2e != 'false' }}\n"]], ["jobs.e2e-shard#scope"]],
    ["まとめのジョブを always() だけにする（文書だけでもシャードの飛ばしで落ちる）", [[GATE_IF_LINE, "    if: ${{ always() }}\n"]], ["jobs.e2e#scope"]],
    ["e2e を打つかを決める手順の基点を push の値にする", [["PR_BASE_SHA: ${{ github.event.pull_request.base.sha }}", "PR_BASE_SHA: ${{ github.event.before }}"]], ["jobs.e2e-scope#run"]],
    ["e2e を打つかを決めるジョブの履歴を浅くする", [[/( {2}e2e-scope:\n(?:.*\n)*? {10})fetch-depth: 0\n/, "$1fetch-depth: 1\n"]], ["jobs.e2e-scope#run"]],
    ["e2e を打つかを決める手順に条件を付ける", [[/( {8}id: scope\n)( {8}env:\n {10}PR_BASE_SHA)/, "$1        if: github.event_name == 'pull_request'\n$2"]], ["jobs.e2e-scope#run"]],
    ["まとめのジョブを e2e-scope が飛ばされても動かす（全体の回が成功したコミットの定期の回で落ちる）", [[GATE_IF_LINE, "    if: ${{ always() && needs.e2e-scope.outputs.e2e != 'false' }}\n"]], ["jobs.e2e#scope"]],
  ])("%s と、その印だけが出る（e2e の組）", (_label, replacements, expected) => {
    expect(e2eGateViolations(ciWith(...replacements))).toEqual(expected);
  });

  it("まとめのジョブの手順は、判定・取り込み・全体の一覧・件数の突き合わせ・33 組の確認の順に並ぶ", () => {
    const steps = ci().doc.jobs?.e2e?.steps ?? [];
    expect(steps[0]?.name).toBe(SHARD_JUDGE_STEP);
    const runs = steps.map((step) => (typeof step.run === "string" ? step.run : ""));
    const at = (word: string) => runs.findIndex((run) => run.includes(word));
    expect(steps.findIndex((step) => typeof step.uses === "string" && step.uses.startsWith("actions/download-artifact@"))).toBeLessThan(at("--list --reporter=json"));
    expect(at("--list --reporter=json")).toBeLessThan(at("executed-tests-cli.ts"));
    expect(at("executed-tests-cli.ts")).toBeLessThan(at("merge-timings-cli.ts"));
    expect(ci().doc.jobs?.e2e?.steps?.some((step) => step.run === "npx playwright install --with-deps chromium")).toBe(false);
  });

  it("シャードは成果物 e2e-shard-<番号> を上げ、まとめのジョブは e2e-shard-* を取り込む", () => {
    const upload = (ci().doc.jobs?.["e2e-shard"]?.steps ?? []).find((step) => typeof step.uses === "string" && step.uses.startsWith("actions/upload-artifact@"));
    expect(upload?.with?.name).toBe("e2e-shard-${{ matrix.shard }}");
    expect(upload?.if).toBe("${{ !cancelled() }}");
    const download = (ci().doc.jobs?.e2e?.steps ?? []).find((step) => typeof step.uses === "string" && step.uses.startsWith("actions/download-artifact@"));
    expect(download?.with?.pattern).toBe("e2e-shard-*");
  });

  it.each([
    ["failure", 1],
    ["cancelled", 1],
    ["skipped", 1],
    ["", 1],
  ])("判定の手順の run は、シャードの結果が %j のとき終了コード %i", (result, code) => {
    const run = ci().doc.jobs?.e2e?.steps?.[0]?.run;
    expect(typeof run).toBe("string");
    expect(judgeStatus(run as string, result)).toBe(code);
  });

  it("判定の手順の run は、シャードの結果が success のときだけ終了コード 0", () => {
    expect(judgeStatus(ci().doc.jobs?.e2e?.steps?.[0]?.run as string, "success")).toBe(0);
  });

  it.each([
    ["success", "success", 0],
    ...["failure", "cancelled", "skipped", ""].flatMap((bad) => [
      [bad, "success", 1],
      ["success", bad, 1],
    ]),
  ] as [string, string, number][])("check の判定は、単体テストが %j・静的な検査が %j のとき終了コード %i", (test, statics, code) => {
    expect(judgeStatus(ci().doc.jobs?.check?.steps?.[0]?.run as string, test, { STATIC_RESULT: statics })).toBe(code);
  });

  it("判定を != failure に変えた作り物は skipped を通してしまい、テストの値で違いが見える", () => {
    expect(judgeStatus('[[ "$SHARD_RESULT" != "failure" ]]', "skipped")).toBe(0);
  });

  it("matrix のジョブを needs から外すと、行列の値つきの名前が必須のチェックに加わる", () => {
    const changed = ciWith([GATE_NEEDS_LINE, "    needs: [e2e-scope]\n"]);
    expect(pullRequestChecks([changed])).toContain("e2e-shard (行列の値つき)");
    expect(pullRequestChecks([ci()])).not.toContain("e2e-shard (行列の値つき)");
    expect(pullRequestChecks([ci()])).toContain("e2e");
    expect(pullRequestChecks([ci()])).not.toContain("e2e-scope");
  });

  it("concurrency は、今の ci.yml で違反が無い", () => {
    expect(concurrencyViolations(ci())).toEqual([]);
  });

  it.each<[string, [string | RegExp, string][], string[]]>([
    ["cancel-in-progress を消す", [[/ {2}cancel-in-progress: .*\n/, ""]], ["concurrency#cancel"]],
    ["cancel-in-progress を true にする（main の動いている実行も取り消す）", [[/ {2}cancel-in-progress: .*\n/, "  cancel-in-progress: true\n"]], ["concurrency#cancel"]],
    ["グループを実行ごとにする（Pull Request でも取り消さない）", [[/group: .*\n/, "group: ci-${{ github.ref }}-${{ github.run_id }}\n"]], ["concurrency#group"]],
    [
      "push のグループをコミットごとにする（続けてマージすると古い push の実行が列に残る）",
      [[/group: .*\n/, "group: ci-${{ github.ref }}-${{ github.event_name == 'push' && github.sha || 'latest' }}\n"]],
      ["concurrency#group"],
    ],
    ["concurrency を消す", [[/concurrency:\n {2}group: .*\n {2}cancel-in-progress: .*\n\n/, ""]], ["concurrency#group", "concurrency#cancel"]],
  ])("%s と当たる", (_label, replacements, expected) => {
    expect(concurrencyViolations(ciWith(...replacements))).toEqual(expected);
  });
});

describe("scheduleViolations・cronHours（main の定期の全体の実行。#1824）", () => {
  const ci = () => loadWorkflowFile(ROOT, CI_PATH);
  const CRON_LINE = '    - cron: "23 0,5,10 * * *"\n';

  it("今の ci.yml で違反が無い", () => {
    expect(scheduleViolations(ci())).toEqual([]);
  });

  it("ancestorsOf は needs をたどって先祖を集め、輪があっても止まる", () => {
    const jobs = { a: {}, b: { needs: "a" }, c: { needs: ["b"] }, d: { needs: ["d", "c"] } } as Record<string, Job>;
    expect([...ancestorsOf(jobs, "c")].sort()).toEqual(["a", "b"]);
    expect([...ancestorsOf(jobs, "d")].sort()).toEqual(["a", "b", "c", "d"]);
    expect([...ancestorsOf(jobs, "a")]).toEqual([]);
    expect([...ancestorsOf(loadWorkflowFile(ROOT, CI_PATH).doc.jobs ?? {}, "e2e-shard")].sort()).toEqual(["e2e-scope", "schedule-scope"]);
  });

  it.each<[string, string[], ReturnType<typeof cronHours>]>([
    ["1 行に 3 つの時", ["23 0,5,10 * * *"], { hours: [0, 5, 10], onTheHour: false }],
    ["3 行", ["7 10 * * *", "7 0 * * *", "7 5 * * *"], { hours: [0, 5, 10], onTheHour: false }],
    ["毎時 0 分", ["0 0,5,10 * * *"], { hours: [0, 5, 10], onTheHour: true }],
    ["毎日でない", ["23 0 * * 1"], null],
    ["分が範囲", ["*/5 0 * * *"], null],
  ])("cronHours は %s を読む", (_label, crons, expected) => {
    expect(cronHours(crons)).toEqual(expected);
  });

  it.each<[string, [string | RegExp, string][], string[]]>([
    ["main への push で全体を流す", [["on:\n  pull_request:", "on:\n  push:\n    branches: [main]\n  pull_request:"]], ["on.push"]],
    ["main への push で全体を流す", [["on:\n  pull_request:", "on:\n  push:\n    branches: [main]\n  pull_request:"]], ["on.push"]],
    ["手動の起動を外す", [["  workflow_dispatch:\n", ""]], ["on.triggers"]],
    ["定期を外す", [[/ {2}schedule:\n(?: {4}#.*\n)?.*cron.*\n/, ""]], ["on.schedule"]],
    ["定期を 1 日 2 回にする", [[CRON_LINE, '    - cron: "23 0,10 * * *"\n']], ["on.schedule"]],
    ["定期を毎時 0 分にする", [[CRON_LINE, '    - cron: "0 0,5,10 * * *"\n']], ["on.schedule"]],
    ["schedule-scope を定期でないときも動かす", [["    if: github.event_name == 'schedule'\n", ""]], ["jobs.schedule-scope#run"]],
    ["check-static を schedule-scope に待たせない", [[/( {2}check-static:\n) {4}needs: \[schedule-scope\]\n {4}if: .*\n/, "$1"]], ["jobs.check-static#full"]],
    [
      "synth を schedule-scope の失敗で飛ばす（流す側に倒れない）",
      [[/( {2}synth:\n {4}needs: \[schedule-scope\]\n) {4}if: .*\n/, "$1    if: ${{ needs.schedule-scope.outputs.full == 'true' }}\n"]],
      ["jobs.synth#full", "jobs.synth#status"],
    ],
    [
      "schedule-notify が e2e-screens を待たない",
      [["    needs: [schedule-scope, check, synth, e2e, e2e-screens, ref-check, workflow-audit]\n", "    needs: [schedule-scope, check, synth, e2e, ref-check, workflow-audit]\n"]],
      ["jobs.schedule-notify#needs"],
    ],
    [
      "schedule-notify を Pull Request でも動かす",
      [["github.event_name == 'schedule' && contains(needs.*.result, 'failure')", "contains(needs.*.result, 'failure')"]],
      ["jobs.schedule-notify#needs"],
    ],
    ["シャードの if から !cancelled() を外す（schedule-scope が飛ばされた回でシャードがいつも飛ぶ。PR #1837）", [["    if: ${{ !cancelled() && needs.e2e-scope.outputs.e2e == 'true' }}\n", "    if: ${{ needs.e2e-scope.outputs.e2e == 'true' }}\n"]], ["jobs.e2e-shard#status"]],
    ["シャードの if を消す", [["    if: ${{ !cancelled() && needs.e2e-scope.outputs.e2e == 'true' }}\n", ""]], ["jobs.e2e-shard#status"]],
    ["まとめのジョブの if を success() にする", [["    if: ${{ always() && needs.e2e-scope.outputs.e2e != 'false' && needs.e2e-scope.result != 'skipped' }}\n", "    if: ${{ success() && needs.e2e-scope.outputs.e2e != 'false' }}\n"]], ["jobs.e2e#status"]],
    ["schedule-notify の手順を替える", [["ci-schedule.ts notify", "ci-schedule.ts other"]], ["jobs.schedule-notify#run"]],
    ["schedule-scope に issues: write を足す", [["      actions: read\n      contents: read\n    outputs:", "      actions: read\n      contents: read\n      issues: write\n    outputs:"]], ["jobs.schedule-scope#permissions"]],
    ["schedule-notify の issues: write を外す", [["      contents: read\n      issues: write\n", "      contents: read\n"]], ["jobs.schedule-notify#permissions"]],
  ])("%s と、その印だけが出る", (_label, replacements, expected) => {
    expect(scheduleViolations(ciWith(...replacements))).toEqual(expected);
  });
});

describe("evaluateIf・simulateRun（Pull Request と定期の回と push で、どのジョブが動くか。#1841）", () => {
  const ci = () => loadWorkflowFile(ROOT, CI_PATH);
  const REPO = "example-owner/example-repo";
  const E2E_JOBS = ["e2e-shard", "e2e", "e2e-screens"];
  /** e2e のほかの短い検査。どの Pull Request でも動く */
  const SHORT_JOBS = ["check-static", "check-test", "check", "synth", "ref-check", "workflow-audit", "leak-check"];
  const pull = (base: string, head: string, headRepo = REPO) => ({
    event_name: "pull_request",
    repository: REPO,
    base_ref: base,
    head_ref: head,
    event: { pull_request: { head: { repo: { full_name: headRepo } } } },
  });
  const resultsOf = (results: Record<string, string>, ids: readonly string[]) => Object.fromEntries(ids.map((id) => [id, results[id]]));
  const all = (ids: readonly string[], result: string) => Object.fromEntries(ids.map((id) => [id, result]));
  /** 必須のチェック（Pull Request で報告するチェック）の結果。GitHub は飛ばしたジョブを成功と数える */
  const requiredResults = (results: Record<string, string>) => pullRequestChecks([ci()]).map((name) => results[name]);

  it("evaluateIf は状態の関数の無い式に暗黙の success() を掛ける", () => {
    expect(evaluateIf("github.event_name == 'pull_request'", { event_name: "pull_request" }, { a: { result: "skipped", outputs: {} } })).toBe(false);
    expect(evaluateIf("${{ !cancelled() && github.event_name == 'pull_request' }}", { event_name: "pull_request" }, { a: { result: "skipped", outputs: {} } })).toBe(true);
    expect(evaluateIf(undefined, {}, { a: { result: "success", outputs: {} } })).toBe(true);
  });

  it.each([
    ["このリポジトリの枝から main へ", pull("main", "feature")],
    ["フォークの枝から main へ", pull("main", "main", "someone/example-repo")],
  ])("%s の Pull Request では、e2e に関わる変更なら e2e の 3 つのジョブがどれも動く", (_label, github) => {
    const results = simulateRun(ci().doc, github, { "e2e-scope": { e2e: "true" } });
    expect(resultsOf(results, [E2E_SCOPE_JOB, ...E2E_JOBS])).toEqual(all([E2E_SCOPE_JOB, ...E2E_JOBS], "success"));
  });

  it("e2e に関わらない変更だけの Pull Request では、e2e の 3 つのジョブを飛ばし、ほかの短い検査は動き、必須のチェックに失敗が無い", () => {
    const results = simulateRun(ci().doc, pull("main", "feature"), { "e2e-scope": { e2e: "false" } });
    expect(resultsOf(results, [E2E_SCOPE_JOB, ...E2E_JOBS])).toEqual({ [E2E_SCOPE_JOB]: "success", ...all(E2E_JOBS, "skipped") });
    expect(resultsOf(results, SHORT_JOBS)).toEqual(all(SHORT_JOBS, "success"));
    expect(requiredResults(results).every((result) => result === "success" || result === "skipped")).toBe(true);
  });

  it("定期の回で全体の回が既に成功したコミットなら、schedule-scope のほかは動かない", () => {
    const results = simulateRun(ci().doc, { event_name: "schedule", repository: REPO }, { "schedule-scope": { full: "false" } });
    expect(Object.entries(results).filter(([, result]) => result === "success").map(([id]) => id)).toEqual(["schedule-scope"]);
  });

  it("main への push では ci が起動せず、漏れの検査 leak-check-push は起動して動く", () => {
    expect(triggerNames(ci().doc)).not.toContain("push");
    const push = loadWorkflowFile(ROOT, LEAK_PUSH_PATH);
    expect((push.doc.on as { push?: { branches?: string[] } }).push?.branches).toContain("main");
    expect(simulateRun(push.doc, { event_name: "push", repository: REPO, ref_name: "main" })["leak-check-push"]).toBe("success");
  });

  it.each<[string, [string | RegExp, string][], string[]]>([
    ["スクリーンショットの比べを e2e-scope に待たせない", [[/( {2}e2e-screens:\n) {4}needs: \[e2e-scope\]\n {4}if: .*\n/, "$1    needs: [schedule-scope]\n    if: ${{ !cancelled() && needs.schedule-scope.outputs.full != 'false' }}\n"]], ["jobs.e2e-screens#scope"]],
    ["e2e-scope で依存を入れない", [["      # コメントだけの変更かを、TypeScript と CSS の構文を解析して決める（#2031）\n      - run: npm ci\n", ""]], ["jobs.e2e-scope#run"]],
  ])("%s と、その印が出る", (_label, replacements, expected) => {
    expect(e2eGateViolations(ciWith(...replacements))).toEqual(expected);
  });
});

describe("integrationFiles・integrationJobs", () => {
  const ci = (): LoadedWorkflow => loadWorkflowFile(ROOT, CI_PATH);

  it("tools/test/ の結合のテストを、相対パスで並べ替えて返す", () => {
    const files = integrationFiles(ROOT);
    expect(files).toEqual([...files].sort());
    expect(files).toContain("tools/test/leak-scan.integration.test.ts");
    expect(files).toContain("tools/test/workflow-audit.integration.test.ts");
    expect(files.every((file) => /^tools\/test\/[^/]+\.integration\.test\.ts$/.test(file))).toBe(true);
  });

  it("絞り込みの語を含むファイルだけを、その手順のジョブで実行する", () => {
    expect(integrationJobs(ci(), "tools/test/leak-scan.integration.test.ts")).toEqual(["leak-check"]);
    expect(integrationJobs(ci(), "tools/test/workflow-audit.integration.test.ts")).toEqual(["workflow-audit"]);
  });

  it("どの絞り込みにも当たらない名前のファイルは、どのジョブでも実行されない", () => {
    expect(integrationJobs(ci(), "tools/test/other.integration.test.ts")).toEqual([]);
    expect(integrationJobViolations(ci(), ["tools/test/other.integration.test.ts"])).toEqual([
      "tools/test/other.integration.test.ts: []",
    ]);
  });

  it("絞り込みの無い手順は、すべてのファイルを実行する", () => {
    const all = ciWith(["npm run test:integration -- workflow-audit", "npm run test:integration"]);
    expect(integrationJobs(all, "tools/test/other.integration.test.ts")).toEqual(["workflow-audit"]);
  });

  it("2 つのジョブが同じファイルを実行すると当たる", () => {
    const twice = ciWith(["npm run test:integration -- workflow-audit", "npm run test:integration -- workflow-audit leak-scan"]);
    expect(integrationJobs(twice, "tools/test/leak-scan.integration.test.ts")).toEqual(["leak-check", "workflow-audit"]);
    expect(integrationJobViolations(twice, ["tools/test/leak-scan.integration.test.ts"])).toEqual([
      "tools/test/leak-scan.integration.test.ts: [leak-check, workflow-audit]",
    ]);
  });

  /** ジョブ `a` の 1 つの手順の `run:` を `run` にした作り物 */
  const runWorkflow = (run: string): LoadedWorkflow => {
    const text = `on: push\njobs:\n  a:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: ${JSON.stringify(run)}\n`;
    return { path: "w.yml", text, doc: docOf(text) };
  };
  const FILE = "tools/test/leak-scan.integration.test.ts";

  it.each([
    ["絞り込みの無いコマンド", "npm run test:integration", true],
    ["前後の空白を除いて比べる", "   npm run test:integration   ", true],
    ["-- の後の絞り込みに当たる", "npm run test:integration -- leak-scan", true],
    ["-- の後の絞り込みに当たらない", "npm run test:integration -- workflow-audit", false],
    ["-- の無い絞り込みにも当たる", "npm run test:integration leak-scan", true],
    ["-- の無い絞り込みに当たらない", "npm run test:integration workflow-audit", false],
    ["-- だけは絞り込みが無い", "npm run test:integration --", true],
    ["-- と空白だけは絞り込みが無い", "npm run test:integration --   ", true],
    ["複数の絞り込みのどれかに当たる", "npm run test:integration -- other  leak-scan", true],
    ["複数の絞り込みのどれにも当たらない", "npm run test:integration -- other workflow", false],
    ["絞り込みはパスの部分文字列で当てる", "npm run test:integration -- tools/test/leak", true],
    ["絞り込みは大文字と小文字を区別する", "npm run test:integration -- Leak-Scan", false],
    ["コマンドの直後に空白が無い行は当たらない", "npm run test:integrationx", false],
    ["別のコマンドの行は当たらない", "npm run test -- leak-scan", false],
    ["行の途中のコマンドは当たらない", "cd x && npm run test:integration", false],
    ["複数行の run のどれかの行で当たる", "echo a\n  npm run test:integration -- leak-scan\necho b", true],
    ["複数行の run のどの行にも無ければ当たらない", "echo a\necho npm run test:integration", false],
    ["-- の後の 2 つ目の -- は絞り込みの語になる", "npm run test:integration -- -- leak-scan", true],
  ])("1 行の判定: %s", (_label, run, expected) => {
    expect(integrationJobs(runWorkflow(run), FILE)).toEqual(expected ? ["a"] : []);
  });

  it("手順もジョブも無ければ、どのジョブも返さない", () => {
    const text = "on: push\njobs:\n  a:\n    runs-on: ubuntu-24.04\n";
    expect(integrationJobs({ path: "w.yml", text, doc: docOf(text) }, FILE)).toEqual([]);
    expect(integrationJobs({ path: "w.yml", text: "", doc: {} as Workflow }, FILE)).toEqual([]);
  });
});

describe("CI の定義", () => {
  const workflows = loadWorkflows(ROOT);
  const ci = workflows.find((workflow) => workflow.path === CI_PATH);

  it("ワークフローを 1 つ以上読む", () => {
    expect(workflows.length).toBeGreaterThan(0);
  });

  it("Pull Request で起動するジョブが報告するチェックの名前の集合が NDF の宣言の必須のチェックと等しい", () => {
    const declared = JSON.parse(readFileSync(DECLARATION, "utf8")) as { ci: { required_checks: string[] } };
    const checks = pullRequestChecks(workflows);
    expect(new Set(checks)).toEqual(new Set(declared.ci.required_checks));
    expect(checks).toHaveLength(declared.ci.required_checks.length);
  });

  it("まとめのジョブの組と e2e の組が、失敗・取り消し・スキップを成功にしない形で、concurrency は Pull Request の動いている実行と、push のまだ始まっていない古い実行だけを取り消す", () => {
    if (!ci) throw new Error("ci.yml を読めない");
    expect(workflows.flatMap((workflow) => shardGroupViolations(workflow).map((mark) => `${workflow.path}#${mark}`))).toEqual([]);
    expect(e2eGateViolations(ci)).toEqual([]);
    expect(concurrencyViolations(ci)).toEqual([]);
  });

  it("結合のテストのファイルは、それぞれちょうど 1 つのジョブで実行される", () => {
    if (!ci) throw new Error("ci.yml を読めない");
    const files = integrationFiles(ROOT);
    expect(files.length).toBeGreaterThan(0);
    expect(integrationJobViolations(ci, files)).toEqual([]);
  });

  describe("PostgreSQL のイメージ（#2689）", () => {
    const SCRIPT = "tools/checks/save-postgres-image.sh";
    const stepsOf = (path: string, id: string) => workflows.find((workflow) => workflow.path === path)?.doc.jobs?.[id]?.steps ?? [];
    const using = (steps: ReturnType<typeof stepsOf>, action: string) => steps.findIndex((step) => String(step.uses).startsWith(`${action}@`));
    const checkTest = stepsOf(CI_PATH, "check-test");
    const warm = stepsOf(".github/workflows/postgres-image.yml", "postgres-image");

    it("配布元から取るのは、キャッシュに写しが無い回だけで、取ったらテストの前に写しを置く", () => {
      for (const steps of [checkTest, warm]) {
        const restore = using(steps, "actions/cache/restore");
        const fetch = steps.findIndex((step) => String(step.run).startsWith(SCRIPT));
        const save = using(steps, "actions/cache/save");
        expect(restore).toBeGreaterThanOrEqual(0);
        expect([fetch, save]).toEqual([restore + 1, restore + 2]);
        const missed = "${{ steps.postgres-image.outputs.cache-hit != 'true' }}";
        expect([steps[restore]?.if, steps[fetch]?.if, steps[save]?.if]).toEqual([undefined, missed, missed]);
      }
      expect(checkTest.findIndex((step) => String(step.run).startsWith("npm run test -- "))).toBeGreaterThan(using(checkTest, "actions/cache/save"));
    });

    it("check-test と main の写しは、同じパスと、イメージの要約値を持つスクリプトから作る同じ鍵を使う", () => {
      const [mine, main] = [checkTest, warm].map((steps) => steps[using(steps, "actions/cache/restore")]?.with);
      expect(mine?.["key"]).toBe(`postgres-image-\${{ hashFiles('${SCRIPT}') }}`);
      expect([main?.["path"], main?.["key"]]).toEqual([mine?.["path"], mine?.["key"]]);
    });

    it("どのワークフローも PostgreSQL のイメージを直に取らず、check-test は読み込んだイメージだけで起こす", () => {
      expect(workflows.filter((workflow) => /postgres:\S*@sha256:|image:\s*\S*postgres/.test(workflow.text)).map((workflow) => workflow.path)).toEqual([]);
      const name = /^LOCAL_NAME=(\S+)$/m.exec(readFileSync(join(ROOT, SCRIPT), "utf8"))?.[1];
      const starts = runsOf(ci?.doc.jobs?.["check-test"]).flatMap((run) => run.match(/^\s*docker run .*$/gm) ?? []);
      expect(starts).toHaveLength(2);
      for (const start of starts) expect(start).toMatch(new RegExp(` --pull=never .* ${name}( |$)`));
    });

    /** 偽の docker を PATH の先に置いてスクリプトを打つ。`failures` 回は取得を断る。sleep は待たせない */
    const runScript = (failures: number) => {
      const dir = mkdtempSync(join(tmpdir(), "postgres-image-"));
      try {
        writeFileSync(join(dir, "sleep"), "#!/bin/sh\n", { mode: 0o755 });
        writeFileSync(
          join(dir, "docker"),
          `#!/bin/sh\necho "$1" >> "${dir}/calls"\n[ "$1" != pull ] || [ "$(grep -c pull "${dir}/calls")" -gt ${failures} ] || { echo toomanyrequests >&2; exit 1; }\n`,
          { mode: 0o755 },
        );
        const { status } = spawnSync("bash", [join(ROOT, SCRIPT), join(dir, "image.tar")], { env: { PATH: `${dir}:${process.env.PATH ?? ""}` }, encoding: "utf8" });
        return { status, calls: readFileSync(join(dir, "calls"), "utf8").trim().split("\n") };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it("取得を断られたら試し直し、取れたら書き出す", () => {
      expect(runScript(2)).toEqual({ status: 0, calls: ["pull", "pull", "pull", "tag", "save"] });
    });

    it("3 回とも断られたら、書き出さずに落ちる", () => {
      expect(runScript(3)).toEqual({ status: 1, calls: ["pull", "pull", "pull"] });
    });
  });

  /** 要約値で固定した、@playwright/test と同じ版の Playwright のイメージ */
  const playwrightImage = (): RegExp => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "apps", "web", "package.json"), "utf8")) as { devDependencies: Record<string, string> };
    return new RegExp(`^mcr\\.microsoft\\.com/playwright:v${String(pkg.devDependencies["@playwright/test"]).replaceAll(".", "\\.")}-noble@sha256:[0-9a-f]{64}$`);
  };

  it("分けた e2e（e2e-shard）は、ブラウザーを apt で入れず、e2e-screens と同じ Playwright のイメージの中で、root でない利用者で打つ（#2149）", () => {
    const job = ci?.doc.jobs?.["e2e-shard"];
    expect(job?.container?.image).toMatch(playwrightImage());
    expect(job?.container?.image).toBe(ci?.doc.jobs?.["e2e-screens"]?.container?.image);
    expect(job?.container?.options).toBe("--ipc=host --user 1001");
    expect(runsOf(job).filter((run) => /playwright install|\bapt/.test(run))).toEqual([]);
  });

  it("スクリーンショットの比べ（e2e-screens）は、要約値で固定した Playwright のイメージの中で、@playwright/test と同じ版で打ち、差が出たら差を上げる", () => {
    if (!ci) throw new Error("ci.yml を読めない");
    const job = ci.doc.jobs?.["e2e-screens"];
    expect(job?.container?.image).toMatch(playwrightImage());
    const runs = (job?.steps ?? []).map((step) => step.run);
    // イメージの中では置き場の持ち主が違うので、組み立てが git の履歴を読む前に置き場を安全と登録する
    const safe = runs.indexOf('git config --global --add safe.directory "$GITHUB_WORKSPACE"');
    expect(safe).toBeGreaterThanOrEqual(0);
    expect(runs.indexOf("npm run e2e:screens -w apps/web")).toBeGreaterThan(safe);
    expect((job?.steps ?? []).some((step) => step.run === "npm run e2e:screens -w apps/web" && step.if === undefined)).toBe(true);
    const upload = (job?.steps ?? []).find((step) => typeof step.uses === "string" && step.uses.startsWith("actions/upload-artifact@"));
    expect([upload?.if, upload?.with?.["path"]]).toEqual(["${{ failure() }}", "apps/web/test-results/screens/"]);
  });

  it("手元の npm run check が打つ検査を、check-static と check-test がどれも条件なしで打つ（#1953）", () => {
    const { scripts } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: { check: string } };
    const steps = ["check-static", "check-test"].flatMap((id) => ci?.doc.jobs?.[id]?.steps ?? []);
    const unconditional = steps.filter((step) => step.if === undefined).map((step) => step.run);
    const sharded = (command: string) => (command === "npm run test" ? 'npm run test -- --shard="$SHARD_INDEX/$SHARD_TOTAL"' : command);
    expect(unconditional).toEqual(expect.arrayContaining([...scripts.check.split(" && ").map(sharded), "npm run deps-check", "npm run knip"]));
    expect(steps.find((step) => String(step.run).startsWith("npm run test -- "))?.env).toEqual({ SHARD_INDEX: "${{ matrix.shard }}", SHARD_TOTAL: "${{ strategy.job-total }}" });
  });

  it("check-static は、拡張機能を束ねる（#2214）", () => {
    expect((ci?.doc.jobs?.["check-static"]?.steps ?? []).some((step) => step.run === "npm run build -w apps/browser-extension" && step.if === undefined)).toBe(true);
  });

  it("分けた e2e は、拡張機能の e2e も条件なしで打つ（#2222）", () => {
    const step = ci?.doc.jobs?.["e2e-shard"]?.steps?.find(({ run }) => run === 'npm run e2e -w apps/browser-extension -- --shard="$SHARD_INDEX/$SHARD_TOTAL"');
    expect([step !== undefined, step?.if, step?.env]).toEqual([true, undefined, { SHARD_INDEX: "${{ matrix.shard }}", SHARD_TOTAL: "${{ strategy.job-total }}" }]);
  });

  it("synth は、Pull Request でマージ先も合成し、データを持つ資源が消えるか置き換わるかを先端と比べる（#1931）", () => {
    const steps = ci?.doc.jobs?.["synth"]?.steps ?? [];
    expect(steps.find((step) => String(step.uses).startsWith("actions/checkout@"))?.with?.["fetch-depth"]).toBe(2);
    const at = (text: string) => steps.findIndex((step) => String(step.run).includes(text));
    const [head, base, check] = [at("npm run synth"), at('git worktree add --detach "$RUNNER_TEMP/base" HEAD^1'), at('node infra/bin/data-loss-check.ts "$RUNNER_TEMP/base" .')];
    expect(head).toBeGreaterThanOrEqual(0);
    expect(base).toBeGreaterThan(head);
    expect(check).toBeGreaterThan(base);
    expect([steps[base]?.if, steps[check]?.if]).toEqual(["${{ github.event_name == 'pull_request' }}", "${{ github.event_name == 'pull_request' }}"]);
  });

  it("ジョブの名前がワークフローの間で重ならない", () => {
    expect(duplicatedJobs(workflows)).toEqual([]);
  });

  it("どのワークフローにも、Pages の公開のジョブの id-token のほかに、資格情報の語が無い", () => {
    const found = workflows.flatMap((workflow) => credentialWords(workflow.text).map((word) => `${workflow.path}#${word}`));
    expect(found.filter((hit) => !PAGES_ALLOWED.includes(hit))).toEqual([]);
  });

  it("leak-check は Pull Request だけで秘密を受けずに探し、leak-check-push は main への push ごとに環境 leak-scan の秘密を受けて探す", () => {
    const push = workflows.find((workflow) => workflow.path === LEAK_PUSH_PATH);
    if (!ci || !push) throw new Error("ci.yml か leak-check-push.yml を読めない");
    expect(leakJobViolations(ci, push)).toEqual([]);
  });

  it("main への push で全体の ci を流さず、1 日 3 回の定期と手動で流し、定期の回の失敗を Issue で知らせる", () => {
    if (!ci) throw new Error("ci.yml を読めない");
    expect(scheduleViolations(ci)).toEqual([]);
  });

  it("issues: write を持つジョブは、定期の回の失敗を知らせる schedule-notify だけ", () => {
    const writers = workflows.flatMap((workflow) =>
      permissionBlocks(workflow.doc)
        .filter((block) => JSON.stringify(block.value).includes('"issues":"write"'))
        .map((block) => `${workflow.path}#${block.scope}`),
    );
    expect(writers).toEqual([`${CI_PATH}#jobs.${SCHEDULE_NOTIFY_JOB}`]);
  });

  it("push で起動するワークフローは、ci が無く、漏れの検査・NDF の契約の照合・文書の公開・PostgreSQL のイメージの写しが main だけで起動する", () => {
    const pushBranches = workflows.flatMap((workflow) => {
      const push = (workflow.doc.on as { push?: { branches?: string[] } } | undefined)?.push;
      return push ? [[workflow.path, push.branches]] : [];
    });
    expect(pushBranches.sort()).toEqual([
      [PAGES_WORKFLOW_PATH, ["main"]],
      [LEAK_PUSH_PATH, ["main"]],
      [join(".github", "workflows", "ndf-contract.yml"), ["main"]],
      [join(".github", "workflows", "postgres-image.yml"), ["main"]],
    ]);
  });

  it("秘密 LEAK_CHECK_PATTERN を読むジョブは leak-check-push と leak-check-secret だけ", () => {
    expect(patternSecretReaders(workflows).sort()).toEqual(
      [`${LEAK_PUSH_PATH}#jobs.leak-check-push`, `${SECRET_WORKFLOW_PATH}#jobs.leak-check-secret`].sort(),
    );
  });

  it("Docker Hub の秘密を読むのは、synth の npm run build:web を打つ 2 つの手順だけ（#2216）", () => {
    const building = (ci?.doc.jobs?.["synth"]?.steps ?? []).filter((step) => String(step.run).includes("npm run build:web"));
    expect(building.map((step) => step.env)).toEqual(
      Array(2).fill({ DOCKERHUB_USERNAME: "${{ secrets.DOCKERHUB_USERNAME }}", DOCKERHUB_TOKEN: "${{ secrets.DOCKERHUB_TOKEN }}" }),
    );
    expect(dockerHubSecretReaders(workflows)).toEqual(building.map((step) => `${CI_PATH}#jobs.synth.${String(step.name)}`));
  });

  it.each<[string, [string | RegExp, string], string]>([
    ["ワークフローの全体", ["permissions:\n", "env:\n  T: ${{ secrets.DOCKERHUB_TOKEN }}\npermissions:\n"], `${CI_PATH}#`],
    ["synth のジョブの全体", ['      AWS_EC2_METADATA_DISABLED: "true"\n', "      T: ${{ secrets.DOCKERHUB_TOKEN }}\n"], `${CI_PATH}#jobs.synth`],
    ["npm ci の手順", ["      - run: npm ci\n", "      - run: npm ci\n        env:\n          T: ${{ secrets['DOCKERHUB_TOKEN'] }}\n"], `${CI_PATH}#jobs.check-static.npm ci`],
  ])("Docker Hub の秘密を%sに渡すと当たる", (_label, replacement, expected) => {
    const added = dockerHubSecretReaders([ciWith(replacement)]).filter((hit) => !dockerHubSecretReaders(workflows).includes(hit));
    expect(added).toEqual([expected]);
  });

  const caller = loadWorkflowFile(ROOT, CALLER_PATH);

  it("起動した人で分ける条件の語が、ワークフローにも見本にも無い", () => {
    expect(actorConditions([...workflows, caller])).toEqual([]);
  });

  it("漏れの検査のワークフローが直に打つスクリプトは、実行の権限を持つ", () => {
    const scripts = SECRET_WORKFLOW_COMMANDS.filter((command) => command.startsWith("tools/"));
    expect(scripts.filter((script) => (statSync(join(ROOT, script)).mode & 0o100) === 0)).toEqual([]);
  });

  it("どのワークフローと見本も、許す起動だけを持つ", () => {
    expect(triggerViolations(workflows, caller)).toEqual([]);
  });

  it("leak-check-secret.yml が決定 4 の形を外れない", () => {
    const secret = workflows.find((workflow) => workflow.path === SECRET_WORKFLOW_PATH);
    if (!secret || !ci) throw new Error("leak-check-secret.yml か ci.yml を読めない");
    expect(secretWorkflowViolations(secret, ci)).toEqual([]);
  });

  it("呼び出しのワークフローの見本が決定 4 の形を外れず、permissions が { contents: read } だけ", () => {
    expect(callerViolations(caller)).toEqual([]);
    expect(permissionViolations(caller.doc)).toEqual([]);
    expect(credentialWords(caller.text)).toEqual([]);
  });

  it("起動の見本が #198 の形を外れず、起動した人で分けず、AWS の資格情報を持たない", () => {
    const dispatcher = loadWorkflowFile(ROOT, DISPATCHER_PATH);
    expect(dispatcherViolations(dispatcher, caller)).toEqual([]);
    expect(actorConditions([dispatcher])).toEqual([]);
    expect(credentialWords(dispatcher.text)).toEqual([]);
  });

  it("最上位の permissions が { contents: read } だけで、ジョブの permissions は、Pages の公開のジョブと定期の 2 つのジョブのほかは持たないか同じ", () => {
    const found = workflows.flatMap((workflow) =>
      permissionViolations(workflow.doc).map((scope) => `${workflow.path}#${scope}`),
    );
    // 定期の 2 つのジョブの権限の値は scheduleViolations が固定する
    const scheduleAllowed = Object.keys(SCHEDULE_PERMISSIONS).map((id) => `${CI_PATH}#jobs.${id}`);
    expect(found.filter((hit) => !PAGES_ALLOWED.includes(hit) && !scheduleAllowed.includes(hit))).toEqual([]);
  });

  describe("文書を GitHub Pages へ出す docs-pages.yml", () => {
    const pages = loadWorkflowFile(ROOT, PAGES_WORKFLOW_PATH);

    it("公開のジョブは、環境 github-pages で deploy-pages だけを動かし、公開に要る権限だけを持つ", () => {
      expect(pagesDeployViolations(pages)).toEqual([]);
    });

    it.each<[string, [string, string], string[]]>([
      ["公開のジョブに contents: write を足す", ["      pages: write\n", "      contents: write\n      pages: write\n"], ["permissions"]],
      ["公開のジョブの環境を替える", ["name: github-pages", "name: other"], ["environment"]],
      ["公開のジョブに手順を足す", ["      - id: deployment\n", "      - run: echo x\n      - id: deployment\n"], ["steps"]],
      ["HTML を作るジョブにも id-token を渡す", ["  docs-build:\n", "  docs-build:\n    permissions:\n      id-token: write\n"], ["id-token"]],
    ])("%sと当たる", (_label, replacement, expected) => {
      expect(pagesDeployViolations(replacedWorkflow(pages, replacement))).toEqual(expected);
    });

    it("docs/nd-factory を図つきの HTML にし、その成果物を作れたときだけ公開する", () => {
      const build = pages.doc.jobs?.["docs-build"];
      const runs = runsOf(build).join("\n");
      expect(runs).toMatch(/ndf records docs html docs\/nd-factory /);
      expect(runs).toContain("--mermaid ");
      expect(String(build?.steps?.at(-1)?.uses)).toMatch(/^actions\/upload-pages-artifact@/);
      expect(needsOf(pages.doc.jobs?.[PAGES_DEPLOY_JOB])).toEqual(["docs-build"]);
    });

    it("HTML にする前に、まとめの文書を断片と用語集のもとのデータから組み立てる（まとめの文書は Git で追わない。#1914）", () => {
      const runs = runsOf(pages.doc.jobs?.["docs-build"]);
      const at = (pattern: RegExp) => runs.findIndex((run) => pattern.test(run));
      const html = at(/ndf records docs html /);
      expect(at(/ndf" records docs build/)).toBeGreaterThan(-1);
      expect(at(/ndf" records docs build/)).toBeLessThan(html);
      expect(at(/ndf" records glossary render/)).toBeLessThan(html);
      expect(at(/ndf" records glossary render/)).toBeGreaterThan(-1);
    });
  });
});
