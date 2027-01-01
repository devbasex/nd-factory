import type { DefaultBranchFacts, DefaultBranchRead, DefaultBranchWanted } from "@nd-factory/contracts/machine-endpoint";
import { repositoryFacts } from "@nd-factory/contracts/rows/local";
import type { SessionJobResult, SessionJobs } from "@nd-factory/contracts/runtime-channel";
import { z } from "zod";
import type { CommandRunner } from "./command.ts";

// 最初の 1 件の案内を開いた会話がある間、既定のブランチの承認の範囲を読む（#4014。docs/nd-factory/detail/users-and-teams.md の「既定のブランチの承認の範囲」）。
// まだマージしていない値を決まったと見せないよう、作業場所のファイルは読まず、`gh` で GitHub に聞く。返すのは決めた値だけで、設定のほかの中身は返さない

/** 読む間隔（ミリ秒） */
const READ_EVERY_MS = 60_000;
/** `gh` を待つ上限（ミリ秒） */
const READ_TIMEOUT_MS = 30_000;
/** `ndf project phase` を待つ上限（ミリ秒）。git と GitHub の履歴を調べるので、十数秒かかる */
const RECOMMEND_TIMEOUT_MS = 120_000;

// ---- コンテナの中の読み取り ----

const phase = repositoryFacts.shape.phase.unwrap();

// GraphQL の HEAD は、既定のブランチの先頭を指す
const QUERY =
  'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){ndf:object(expression:"HEAD:.ndf"){...on Tree{entries{name}}} project:object(expression:"HEAD:.ndf/project.json"){...on Blob{text isTruncated}}}}';
const answer = z.looseObject({
  data: z.looseObject({
    repository: z.looseObject({
      ndf: z.looseObject({ entries: z.array(z.unknown()).optional() }).nullable(),
      project: z.looseObject({ text: z.string().nullish(), isTruncated: z.boolean().optional() }).nullable(),
    }),
  }),
});

const strategy = z.looseObject({
  branches: z.looseObject({ production: z.string(), base: z.string() }),
  deploy_environments: z.array(z.looseObject({ branch: z.string().optional(), channel: z.enum(["production", "base"]).optional(), approval: z.boolean().optional() })).optional(),
});
const project = z.looseObject({ phase: z.unknown().optional(), branch_strategy: strategy.optional() });

const jsonOf = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/**
 * 本番のブランチへのマージの承認を、phase と別に設定してあるか。NDF の `Strategy.production_approval` と同じ決まりで見る。
 * ベースと本番のブランチが別なら、いつも承認が要る。同じなら、本番のブランチに当たる環境の 1 つでも要るとしたか、すべてが要るか要らないかを書いたとき
 */
function isApprovalSet({ branches, deploy_environments = [] }: z.infer<typeof strategy>): boolean {
  if (branches.base !== branches.production) return true;
  const marks = deploy_environments.filter(({ branch, channel }) => (branch ?? (channel === undefined ? undefined : branches[channel])) === branches.production).map(({ approval }) => approval);
  return marks.includes(true) || (marks.length > 0 && !marks.includes(undefined));
}

/** `.ndf/project.json` の中身から、承認の範囲の値だけを選ぶ。読めない値は省く */
function approvalOf(text: string): Omit<DefaultBranchFacts, "ndf"> {
  const parsed = project.safeParse(jsonOf(text));
  if (!parsed.success) return {};
  const decided = phase.safeParse(parsed.data.phase);
  const isPhaseUnreadable = parsed.data.phase !== undefined && !decided.success;
  const isElsewhere = parsed.data.branch_strategy !== undefined && isApprovalSet(parsed.data.branch_strategy);
  // 読めない phase に「別の設定は無い」を添えると、どちらも設定されていないと読まれる
  return { ...(decided.success ? { phase: decided.data } : {}), ...(isPhaseUnreadable && !isElsewhere ? {} : { approval_elsewhere: isElsewhere }) };
}

/** 仕事 `read_default_branch` の実装。読めなければ null */
export async function readDefaultBranch(gh: CommandRunner, repository: string, signal?: AbortSignal): Promise<DefaultBranchFacts | null> {
  const [owner = "", name = ""] = repository.split("/");
  const result = await gh(["api", "graphql", "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `query=${QUERY}`], { timeoutMs: READ_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
  const read = result.code === 0 ? answer.safeParse(jsonOf(result.stdout)).data?.data.repository : undefined;
  if (read === undefined) return null;
  const ndf = (read.ndf?.entries ?? []).length > 0;
  // ファイルが無ければ、どちらも設定されていない
  if (read.project === null) return { ndf, approval_elsewhere: false };
  return { ndf, ...(typeof read.project.text === "string" && read.project.isTruncated !== true ? approvalOf(read.project.text) : {}) };
}

const recommendation = z.looseObject({ items: z.tuple([z.looseObject({ recommended: z.looseObject({ value: phase.nullable() }) })]) });

/** 仕事 `recommend_phase` の実装。NDF がどれも勧めなければ value が null、調べられなければ全体が null */
export async function recommendPhase(sh: CommandRunner, signal?: AbortSignal): Promise<SessionJobResult<"recommend_phase">> {
  const result = await sh(["-c", 'cd "/work/$ND_RELAY_CONTAINER_NAME" && ndf project phase'], { timeoutMs: RECOMMEND_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
  const read = result.code === 0 ? recommendation.safeParse(jsonOf(result.stdout)).data : undefined;
  return read === undefined ? null : { value: read.items[0].recommended.value };
}

// ---- 頼まれている間の繰り返し ----

type DefaultBranchReaderDeps = {
  readonly jobs: Pick<SessionJobs, "read_default_branch" | "recommend_phase">;
  /** 前に送った値から変わった結果ができた */
  readonly onChanged: () => void;
  readonly signal?: AbortSignal | undefined;
};

/** 頼まれているセッション 1 つ。result はまだ送っていない結果、sent は最後に送った結果の中身 */
type Watch = {
  readonly wanted: DefaultBranchWanted;
  readAtMs: number;
  reading: boolean;
  result: DefaultBranchRead | null;
  sent: string | null;
  recommended: SessionJobResult<"recommend_phase">;
};

const watchOf = (wanted: DefaultBranchWanted): Watch => ({ wanted, readAtMs: 0, reading: false, result: null, sent: null, recommended: null });

/** 頼まれているセッションごとに、1 分に 1 回読む。頼みに載らなくなったセッションは、覚えた値ごと捨てて読むのをやめる */
export function createDefaultBranchReader({ jobs, onChanged, signal }: DefaultBranchReaderDeps) {
  let watches = new Map<string, Watch>();
  const isChanged = ({ result, sent }: Watch): boolean => result !== null && JSON.stringify(result) !== sent;
  /** まだ頼まれているか。読む間に頼みが終わったら、続きを読まず、送らない */
  const isWanted = (watch: Watch): boolean => signal?.aborted !== true && watches.get(watch.wanted.session_id) === watch;

  const settle = (watch: Watch, facts: DefaultBranchFacts | null): void => {
    if (!isWanted(watch)) return;
    const recommended = watch.recommended?.value ?? null;
    watch.result = { session_id: watch.wanted.session_id, facts: facts === null || recommended === null ? facts : { ...facts, phase_recommended: recommended } };
    if (isChanged(watch)) onChanged();
  };

  const read = async (watch: Watch): Promise<void> => {
    const { session_id } = watch.wanted;
    const facts = await jobs.read_default_branch(watch.wanted).catch(() => null);
    settle(watch, facts);
    // 勧める値は、範囲がまだ決まっていないときだけ使う。調べるのに時間がかかるので、先に読めた値を送り、調べられたら、頼みが終わるまで覚えておく
    const isUndecided = facts?.approval_elsewhere === false && facts.phase === undefined;
    if (!isUndecided || watch.recommended !== null || !isWanted(watch)) return;
    watch.recommended = await jobs.recommend_phase({ session_id }).catch(() => null);
    if (watch.recommended !== null) settle(watch, facts);
  };

  return {
    /** ハートビートの応答の頼みを受ける。無ければ空を渡す */
    accept: (wanted: readonly DefaultBranchWanted[]): void => {
      watches = new Map(wanted.map((one) => [one.session_id, watches.get(one.session_id) ?? watchOf(one)]));
    },
    /** 間隔の来たセッションを、裏で読み始める */
    poll: (at: number): void => {
      for (const watch of watches.values()) {
        if (watch.reading || at < watch.readAtMs) continue;
        watch.readAtMs = at + READ_EVERY_MS;
        watch.reading = true;
        void read(watch).finally(() => {
          watch.reading = false;
        });
      }
    },
    results: (): DefaultBranchRead[] => [...watches.values()].flatMap(({ result }) => (result === null ? [] : [result])),
    hasChanges: (): boolean => [...watches.values()].some(isChanged),
    /** サーバーが受けた結果を、送り終えたと覚える */
    sent: (results: readonly DefaultBranchRead[]): void => {
      for (const watch of watches.values()) {
        if (watch.result === null || !results.includes(watch.result)) continue;
        watch.sent = JSON.stringify(watch.result);
        watch.result = null;
      }
    },
    /** 時計が戻された。先の時刻で覚えた待ちを捨てる */
    clockBack: (): void => {
      for (const watch of watches.values()) watch.readAtMs = 0;
    },
  };
}
