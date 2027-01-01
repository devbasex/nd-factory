import type { HeartbeatPlace, MessageState, QuestionState } from "@nd-factory/contracts/machine-endpoint";
import type { SessionSkill } from "@nd-factory/contracts/session-commands";
import type { CollectorUnavailable, CollectResult } from "../collect.ts";
import { type ChangedStatus, type ContainerScan, type Conv, keyOf } from "../conversations.ts";
import type { ChangedLog, LogProbe } from "../pause-ranges.ts";
import { compactedOfReads, skillsOfReads } from "../session-commands.ts";
import type { StatusRecord, TranscriptRecord } from "../state.ts";
import type { RunBase } from "./base.ts";

// コンテナから最後に読めたもの。書くのは読む回（chunks.ts）だけで、ほかの領域は読む

export type Readings = {
  /** 会話ログごとの送信の記録 */
  readonly records: TranscriptRecord[];
  sentStatuses: StatusRecord[];
  /** 最後に読めた会話（収集コンテナを使えない回は前の値のまま。増えた分は持たない） */
  containerScan: ContainerScan | null;
  /** セッションファイルが消えた後も送り切るまで残す会話ログ（`carryOverContainers`） */
  containerDraining: Conv[];
  /** 収集コンテナの状態（ハートビートの `collector`）と、最後の回に読めたか（読めない回は `places` を載せない）と、最後に読めた結果 */
  collectorState: "running" | CollectorUnavailable;
  collectorOk: boolean;
  collectorLast: CollectResult | null;
  /** この回に読めなかった開発コンテナ（会話のコンテナの ID）。問いと会話の今の状態が分からない */
  devUnread: ReadonlySet<string>;
  /** 最後に収集コンテナで読めた、問いの状態 */
  questions: (QuestionState & { container_id: string })[];
  /** 会話ごとの文の受け渡しの状態。置いたときは、置いた後の状態に替える */
  messageStates: (MessageState & { container_id: string })[];
  /** この回に収集コンテナで見た、開発コンテナの会話ログの大きさ（パスごと） */
  containerProbes: Map<string, LogProbe>;
  /** この回に収集コンテナが返した、一時停止の後に書かれた会話ログ（開発コンテナの ID ごと。一覧を作れなかったコンテナは入らない） */
  containerChanged: Map<string, readonly ChangedLog[]>;
  lastSweptAtMs: number | null;
  /** 置き場ごとの、最後に動いているのを見た時刻（ハートビートの `places` の `last_seen_at`）、最後に送った状態、その状態に変わった時刻 */
  readonly placeSeen: Map<string, { at: number; state: HeartbeatPlace["state"]; changedAt: number }>;
  /** 一時停止で凍っているセッションのコンテナ。会話のプロセスを確かめず、最後に知らせた様子を残す */
  pausedPlaces: ReadonlySet<string>;
  /** 最後のハートビートに載せた置き場（状態の写しの「集めているコンテナ」） */
  lastPlaces: HeartbeatPlace[];
  /** 会話（keyOf）ごとの、会話ログの最後の `skill_listing` の行の Skill（メモリ） */
  readonly sessionSkills: Map<string, SessionSkill[]>;
  /** 会話（keyOf）ごとの、会話ログに要約の区切りの行を最後に読んだ時刻（メモリ） */
  readonly compactedAt: Map<string, number>;
  allConvs(): Conv[];
  reportedAll(): ContainerScan["reported"];
  pendingStatuses(): ChangedStatus[];
  noteSkills(reads: CollectResult["reads"]): void;
  markStatusesSent(sent: readonly ChangedStatus[]): void;
  /** 置き場の会話の status を、変わっていなくても次のハートビートで送る */
  resendStatuses(containerId: string): void;
};

export function createReadings({ initial, keep, now }: RunBase): Readings {
  /** 送る対象の会話ログ。同じ手元の会話では、前の会話ログ（`containerDraining`）の残りを先に送る */
  const allConvs = (): Conv[] => [...readings.containerDraining, ...(readings.containerScan?.convs ?? [])];
  /** この回に読めた会話ログの増えた分から、本体の会話の最後の Skill を覚える。会話ログを頭から読み直さない */
  const noteSkills = (reads: CollectResult["reads"]): void => {
    for (const { containerId, sessionId, skills } of skillsOfReads(reads, allConvs())) readings.sessionSkills.set(keyOf(containerId, sessionId), skills);
    for (const { containerId, sessionId } of compactedOfReads(reads, allConvs())) readings.compactedAt.set(keyOf(containerId, sessionId), now());
  };
  /** status のうち、最後に送った値から変わったもの */
  const pendingStatuses = (): ChangedStatus[] =>
    (readings.containerScan?.statuses ?? []).filter((s) => readings.sentStatuses.find((r) => r.container_id === s.containerId && r.session_id === s.sessionId)?.sha256 !== s.sha256);
  const reportedAll = (): ContainerScan["reported"] => readings.containerScan?.reported ?? [];

  const markStatusesSent = (sent: readonly ChangedStatus[]): void => {
    if (sent.length === 0) return;
    readings.sentStatuses = [
      ...readings.sentStatuses.filter((r) => !sent.some((s) => s.containerId === r.container_id && s.sessionId === r.session_id)),
      ...sent.map((s) => ({ container_id: s.containerId, session_id: s.sessionId, sha256: s.sha256 })),
    ];
  };

  const resendStatuses = (containerId: string): void => {
    readings.sentStatuses = readings.sentStatuses.filter((r) => r.container_id !== containerId);
  };

  const readings: Readings = {
    records: [...(initial.transcripts ?? [])],
    sentStatuses: [...(initial.status_sent ?? [])],
    containerScan: null,
    containerDraining: [],
    collectorState: "not_used",
    collectorOk: false,
    collectorLast: null,
    devUnread: new Set(),
    questions: [],
    messageStates: [],
    containerProbes: new Map(),
    containerChanged: new Map(),
    lastSweptAtMs: initial.last_sweep_at ?? null,
    placeSeen: new Map(),
    pausedPlaces: new Set(),
    lastPlaces: [],
    sessionSkills: new Map(),
    compactedAt: new Map(),
    allConvs,
    reportedAll,
    pendingStatuses,
    noteSkills,
    markStatusesSent,
    resendStatuses,
  };
  keep(() => ({ transcripts: readings.records, status_sent: readings.sentStatuses }));
  return readings;
}
