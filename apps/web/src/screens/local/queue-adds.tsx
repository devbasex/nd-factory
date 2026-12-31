import { useState } from "react";
import type { ListRow, OneItem, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { classifyRead } from "../shared/reply-verdict.ts";
import type { RefusalNext } from "../shared/refusal-next.ts";
import { type SettingsAction, useSettingsAction } from "../shared/settings-action.ts";
import { AskDialog } from "../shared/settings-parts.tsx";
import { isThemeTalk } from "../shared/theme-talk.ts";
import type { OrderBlock } from "./queue-order.tsx";
import type { SessionQueue } from "./queue-view.ts";

// 計画に無い自分の Issue / チケットを計画に入れる頼みの様子（#2616。docs/nd-factory/detail/own-issues.md の「計画に入れる」）。
// 頼みの正本はコンテナの行の queue_adds で、ここが持つのは、それが届くまでの間と、題・API が断った理由だけ

type ContainerRow = ListRow<"session_containers.list">;
export type OwnIssues = OneItem<"session_own_issues.get">;
/** 自分が担当のもの（own）と、自分が起票し自分が担当でないもの（authored。#3063）のどちらか */
export type OwnKind = "own" | "authored";
export type OwnIssue = OwnIssues["issues"][number];
type ServerAdd = NonNullable<ContainerRow["queue_adds"]>[number];
type AddHow = ServerAdd["how"];

/** NDF が受けてから、計画に現れるのを待つ長さ（ミリ秒）。計画には次の判断で入り、nd ランタイムは 1 分ごとにキューを読む */
const APPEAR_WAIT_MS = 5 * 60_000;
/** API が受けた頼みが、コンテナの行に現れるのを待つ長さ（ミリ秒）。行は 5 秒ごとに読む */
const LISTED_WAIT_MS = 60_000;
/** 「条件を待つ Issue」に入ったことを知らせておく長さ（ミリ秒） */
const HELD_NOTE_MS = 10 * 60_000;

/** 押す前に分かる、計画に入れられない理由。持ち主でなければカードごと出さない。PC がつながっていないときは押せて、押した行に理由と次の一手を出す */
type AddBlock = Exclude<OrderBlock, "not_owner" | "machine" | "unsupported">;

/** 頼み 1 つの今。waiting は計画に現れるのを待つ、failed は断られた、absent は NDF が受けたのに届いたキューに無い、landed は計画に入った */
export type OwnAdd = {
  key: string;
  github: string;
  number: number;
  tracker: ServerAdd["tracker"];
  how: AddHow;
  /** このページで頼んだ Issue。読み直した後は、題が分からず null */
  issue: OwnIssue | null;
  state: "waiting" | "failed" | "absent" | "landed";
  problem: string | null;
  /** できるようになれば通る理由で断られたときの、次の一手。無ければ null */
  next: RefusalNext | null;
  at: number;
};

/** このページで頼んだもの。addId は API が受けた頼みの ID で、受ける前は null。refused は API が断ったか、送れたかを確かめられなかった理由 */
type Made = Pick<OwnAdd, "key" | "github" | "number" | "tracker" | "how" | "next" | "at"> & { issue: OwnIssue; addId: string | null; refused: string | null };

export const ownKey = ({ github, number }: Pick<OwnIssue, "github" | "number">): string => `${github.toLowerCase()}#${number}`;

/** 計画に入ったか、実行が動いているか。止まったままの古い実行は、計画にあるものに数えない */
const MOVING_RUNS: ReadonlySet<string> = new Set(["running", "queued", "waiting"]);
export function isPlanned(queue: SessionQueue | null, issue: Pick<OwnIssue, "github" | "number">): boolean {
  const isSame = (github: string | undefined): boolean => github?.toLowerCase() === issue.github.toLowerCase();
  return queue !== null && (queue.items.some((item) => isSame(item.github) && item.name === `#${issue.number}`) || queue.runs.some((run) => isSame(run.github) && run.issue === issue.number && MOVING_RUNS.has(run.result)));
}

/** 届いた頼みの今。待っている間に計画に現れたら、結果を待たずに入ったものとする */
function stateOf(add: Pick<ServerAdd, "state" | "at">, planned: boolean, nowMs: number): OwnAdd["state"] {
  if (add.state === "failed") return "failed";
  if (planned) return "landed";
  return add.state === "pending" || nowMs - Date.parse(add.at) < APPEAR_WAIT_MS ? "waiting" : "absent";
}

/** 進捗のパネルへ渡す、計画に入れる頼みの様子と頼み方 */
export type QueueAdds = {
  adds: readonly OwnAdd[];
  /** 計画に入れられない理由。入れられるなら null */
  block: AddBlock | null;
  machineId: string;
  /** 頼みを送っている途中か。送り終えるまで、次の頼みを受けない */
  sending: boolean;
  add: (issue: OwnIssue, tracker: OwnAdd["tracker"], how: AddHow) => void;
  /** 照合できない間に聞く中身を AddAskDialog が出す */
  action: SettingsAction;
  io: ScreenIo;
  /** 計画に無い自分の Issue / チケットを読む。refresh は、API が覚えた結果を使わずに読み直す */
  load: (kind: OwnKind, refresh: boolean) => Promise<{ item: OwnIssues } | { reason: string | null }>;
};

/** 計画に入れる頼みの様子。持ち主でないか、計画を持たない相談のセッションなら null */
export function useQueueAdds(
  client: RouteClient<"R17">,
  io: ScreenIo,
  { container, queue, block }: { container: ContainerRow | null; queue: SessionQueue | null; block: OrderBlock | null },
): QueueAdds | null {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo: "", failed: "local.queue.own.unknown" });
  const [made, setMade] = useState<readonly Made[]>([]);
  if (block === "not_owner" || container === null || isThemeTalk(container)) return null;

  const nowMs = io.clock.epochMs();
  const listed = container.queue_adds ?? [];
  const adds = new Map<string, OwnAdd>();
  // 同じ Issue の頼みは、後のものが今の様子
  for (const { github, number, tracker, how, state, problem, at } of listed) {
    const key = ownKey({ github, number });
    const issue = made.find((one) => one.key === key)?.issue ?? null;
    adds.set(key, { key, github, number, tracker, how, issue, state: stateOf({ state, at }, isPlanned(queue, { github, number }), nowMs), problem, next: null, at: Date.parse(at) });
  }
  // 送り終えたのに ID の無い頼みは、断られたか、送れたかを確かめられなかったもの。聞いたのに送らなかったものは、理由が無いので元のままに戻す
  const settled = (one: Made): Made[] => {
    if (one.addId !== null || one.refused !== null || action.busy || action.asked !== null) return [one];
    if (action.note === null) return [];
    const next = action.note.refused?.next ?? null;
    return [{ ...one, refused: t(action.note.key, action.note.params), next: next?.kind === "register" ? { kind: "register", projectId: container.project_id } : next }];
  };
  for (const { addId, refused, ...one } of made.flatMap(settled)) {
    if (addId !== null && (listed.some(({ add_id }) => add_id === addId) || nowMs - one.at > LISTED_WAIT_MS)) continue;
    if (refused === null) adds.set(one.key, { ...one, state: isPlanned(queue, one) ? "landed" : "waiting", problem: null });
    // 確かめられなかった頼みを、実は API が受けていれば、届いた方に合わせる
    else if (adds.get(one.key)?.state !== "waiting") adds.set(one.key, { ...one, state: "failed", problem: refused });
  }

  return {
    adds: [...adds.values()],
    block: block === "unsupported" || block === "machine" ? null : block,
    machineId: container.machine_id,
    sending: action.busy,
    action,
    io,
    load: async (kind, refresh) => {
      const reply = await client.call("session_own_issues.get", [{ machine_id: container.machine_id, session_id: container.session_id, ...(kind === "authored" ? { authored: true as const } : {}), ...(refresh ? { refresh: true as const } : {}) }]).catch(() => null);
      const read = reply === null ? null : classifyRead(reply, "get");
      if (read?.kind === "rows") return { item: (read.results[0] as { item: OwnIssues }).item };
      return { reason: read?.kind === "error" ? (read.reason ?? null) : null };
    },
    add: (issue, tracker, how) => {
      const at = io.clock.epochMs();
      const { github, number } = issue;
      const key = ownKey(issue);
      setMade((now) => [...now.flatMap(settled).filter((one) => one.key !== key), { key, github, number, tracker, how, issue, at, addId: null, refused: null, next: null }]);
      action.run("session_queue_issues.add", { github, tracker, number, how }, { ids: { machine_id: container.machine_id, session_id: container.session_id } }, "local.queue.own.adding", (item) =>
        setMade((now) => now.map((one) => (one.key === key && one.at === at ? { ...one, addId: String(item["add_id"]) } : one))),
      );
    },
  };
}

/** 照合できない間に計画に入れようとしたとき、送るかを聞くダイアログ（#687）。計画に入れる前の確認ではない */
export function AddAskDialog({ own }: { own: QueueAdds }) {
  return <AskDialog action={own.action} />;
}

/** 順番待ちに「計画に入れています」と出す頼み */
export const placingAdds = (own: QueueAdds | null): OwnAdd[] => (own?.adds ?? []).filter(({ state, how }) => state === "waiting" && how.kind === "plan");

/** 計画に入ってから間もない頼み。条件を待つ側に入ったことを知らせるのに使う */
export const landedAdds = (own: QueueAdds | null, nowMs: number): OwnAdd[] => (own?.adds ?? []).filter(({ state, how, at }) => state === "landed" && how.kind === "plan" && nowMs - at < HELD_NOTE_MS);
