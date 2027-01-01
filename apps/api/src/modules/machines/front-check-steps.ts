import { FRONT_RESTART_WAIT_MS, type FrontSides, type FrontTarget, isFrontHolding } from "@nd-factory/contracts/front-check";
import type { HeartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import type { SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { FrontCandidate } from "@nd-factory/contracts/rows/local/front-watches";
import type { TransactItem } from "@nd-factory/core/conditional-write";
import type { FrontTalk } from "../local/front-asks.ts";
import type { LocalMachineRoutes } from "../local/index.ts";
import type { AskAudit } from "../local/queue-asks.ts";
import { noticeMismatches } from "./front-check-notices.ts";
import type { MachineAuthOk, MachineEndpointDeps } from "./machine-auth.ts";

// 照らし（docs/nd-factory/detail/decisions.md の「食い違いの照らし」）の、自動で直らなかった後の段。会話へ頼むか、終わった会話を始め直すか、持ち主に知らせるかを決め、書き込みを返す。自分では書かない

/** 直しの段を終えた食い違い 1 つ。kind は、次の段（front-check.ts の frontStepOf） */
export type FrontDue = { readonly kind: "ask" | "notice"; readonly target: FrontTarget; readonly candidate: FrontCandidate; readonly sides?: FrontSides | undefined };
/** 決めた段。next は、印を付けた候補への差し替え。restarts は、writes を書いた後に始め直すセッション */
type FrontSteps = {
  readonly next: ReadonlyMap<FrontCandidate, FrontCandidate>;
  readonly asked: readonly FrontCandidate[];
  readonly noticed: readonly FrontCandidate[];
  readonly writes: readonly TransactItem[];
  readonly restarts: readonly SessionContainerRow[];
  /** 上限を超えて、次の回に回したセッションの数 */
  readonly remaining: number;
};
type StepDeps = {
  readonly auth: MachineAuthOk;
  readonly request: Pick<HeartbeatRequest, "containers">;
  readonly deps: Pick<MachineEndpointDeps, "db" | "clock">;
  readonly local: Pick<LocalMachineRoutes, "frontAsks">;
  readonly audit: AskAudit;
  readonly nowMs: number;
  /** nd ランタイムの更新も、この回に持ち主へ知らせるか */
  readonly isUpdateNoticed: boolean;
};

/** 1 回に扱うセッションの数。頼む文と印を 1 つのトランザクション（100 件まで）で書くため。残りは次の回に扱う */
const SESSIONS_MAX = 40;
const NO_STEPS: FrontSteps = { next: new Map(), asked: [], noticed: [], writes: [], restarts: [], remaining: 0 };

/** 始め直した会話を、まだ待ってよいか */
const isAwaited = ({ restarted_at }: FrontCandidate, nowMs: number): boolean => restarted_at !== undefined && nowMs - Date.parse(restarted_at) < FRONT_RESTART_WAIT_MS;

/** 食い違いの次の段を、セッションごとにまとめて決める */
export async function frontSteps({ auth, request, deps, local, audit, nowMs, isUpdateNoticed }: StepDeps, due: readonly FrontDue[], sessions: ReadonlyMap<string, SessionContainerRow>): Promise<FrontSteps> {
  if (due.length === 0 && !isUpdateNoticed) return NO_STEPS;
  const at = new Date(nowMs).toISOString();
  const dueRows = [...new Set(due.map(({ candidate }) => candidate.session_id))].flatMap((id) => sessions.get(id) ?? []);
  const rows = dueRows.slice(0, SESSIONS_MAX);
  const remaining = dueRows.length - rows.length;
  // 止まっているセッションへは頼まず、始め直しもしない
  const isAsk = ({ kind, target, candidate }: FrontDue): boolean => kind === "ask" && !isFrontHolding(target, candidate.reason);
  const asking = rows.filter(({ session_id }) => due.some((one) => one.candidate.session_id === session_id && isAsk(one)));
  const asks = asking.length === 0 ? null : await local.frontAsks(deps.db, { machineId: auth.machineId, sessions: asking, clock: deps.clock, audit });

  // 行が古く、実際のコンテナは止まっているときも、頼める会話は無い
  const reported = request.containers?.sessions;
  const isStopped = ({ session_id }: SessionContainerRow): boolean => reported !== undefined && reported.find((one) => one.session_id === session_id)?.state !== "running";

  const next = new Map<FrontCandidate, FrontCandidate>();
  const asked: FrontCandidate[] = [];
  const noticed: FrontCandidate[] = [];
  const writes: TransactItem[] = [];
  const restarts: SessionContainerRow[] = [];
  for (const row of rows) {
    const own = due.filter(({ candidate }) => candidate.session_id === row.session_id);
    const toAsk = own.filter(isAsk);
    noticed.push(...own.filter((one) => !isAsk(one)).map(({ candidate }) => candidate));
    if (toAsk.length === 0 || asks === null) continue;
    const talk: FrontTalk = isStopped(row) ? { kind: "none" } : asks.talkOf(row);
    if (talk.kind === "talk") {
      writes.push(...asks.writes(talk, toAsk));
      for (const { candidate } of toAsk) {
        asked.push(candidate);
        next.set(candidate, { ...candidate, asked: { at, to: talk.to } });
      }
      continue;
    }
    // 終わったばかりの会話は、次の回に見分ける
    if (talk.kind === "waiting") continue;
    const left = toAsk.map(({ candidate }) => candidate).filter((candidate) => !isAwaited(candidate, nowMs));
    const restarting = talk.kind === "ended" ? left.filter(({ restarted_at }) => restarted_at === undefined) : [];
    if (restarting.length > 0) restarts.push(row);
    for (const candidate of restarting) next.set(candidate, { ...candidate, restarted_at: at });
    noticed.push(...left.filter((candidate) => !restarting.includes(candidate)));
  }
  const told = noticeMismatches(auth.row, noticed, nowMs, isUpdateNoticed);
  for (const [index, candidate] of told.candidates.entries()) next.set(noticed[index]!, candidate);
  return { next, asked, noticed, writes: [...writes, ...told.writes], restarts, remaining };
}
