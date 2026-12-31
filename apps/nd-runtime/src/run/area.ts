import type { HeartbeatContainers, HeartbeatRequest, HeartbeatResponse, SocketMessage } from "@nd-factory/contracts/machine-endpoint";
import type { RelayReading } from "../approval-triages.ts";
import { DUE_KINDS, type DueFlags, type RequestKind } from "../schedule.ts";
import type { SessionPlace } from "../session-approvals.ts";
import type { Step } from "./link.ts";

// `run` の領域の形。領域は、送る手順と、ほかの回し手（繰り返し・ハートビート・コンテナの読み取り）から呼ばれる口を 1 か所に持つ。
// 送るものを足すときは run/areas/ に領域のファイルを置き、送る順を schedule.ts に足す。`run.ts` は変えない

export type Steps = { readonly [K in RequestKind]?: () => Promise<Step> };
type HeartbeatSessions = NonNullable<HeartbeatContainers["sessions"]>;

export type RunArea = {
  /** 送る種類ごとの手順 */
  readonly steps?: Steps;
  /** 送るものがある印。一時停止の間は呼ばない */
  due?(): DueFlags;
  /** 一時停止の間も送るものがある印 */
  dueWhilePaused?(): DueFlags;
  /** ハートビートで、次の間隔を待たずに知らせるものがあるか */
  unreported?(): boolean;
  /** PC が休むか終わる前に、会話の送信より先に届けるハートビートがあるか */
  isHurried?(): boolean;
  /** ハートビートに足す欄 */
  heartbeat?(): Partial<HeartbeatRequest>;
  /** ハートビートを送る直前。送ると片付く印を下ろす */
  sending?(): void;
  /** ハートビートの応答を受けた */
  heard?(response: HeartbeatResponse, sessions: HeartbeatSessions): void;
  /** サーバーがハートビートを受けた。`body` で送ったものを、送り終えたと覚える */
  reported?(body: HeartbeatRequest): void;
  /** WebSocket の合図を受けた */
  woken?(type: SocketMessage["type"]): void;
  /** Docker を使えると、ハートビートの前に確かめた */
  dockerReady?(): void;
  /** nd ランタイムの更新を待たせるか */
  busy?(): boolean;
  /** nd ランタイムのコンテナの部分の入れ替えを待たせるか */
  usesPart?(): boolean;
  /** 繰り返しの 1 回ごと。間隔が来ていれば、裏で読み始める */
  poll?(at: number): void;
  /** セッションのコンテナの中を読む回。変わったものがあれば真 */
  readSessions?(): Promise<boolean>;
  /** コンテナの中のコマンドの依頼を見に行く回で、動いているコンテナ 1 つから読んだもの（reading）の、自分の依頼を受ける。すぐ送るものがあれば真 */
  readRequests?(reading: RelayReading, place: SessionPlace): Promise<boolean>;
  /** 送信の一時停止の間も readRequests を呼ぶか。サーバーへ何も送らずに答える依頼だけが真にする */
  readonly answersWhilePaused?: true;
  /** 一時停止した */
  pausing?(): void;
  /** 時計が戻された。先の時刻で覚えた待ちを捨てる */
  clockBack?(): void;
  /** `run` を終える */
  close?(): void;
};

/** 領域の手順を 1 つの表にする。同じ種類を 2 つの領域が持つときと、送る順にある種類の手順が無いときは投げる */
export function stepsOf(areas: readonly RunArea[]): Steps {
  const entries = areas.flatMap((area) => Object.entries(area.steps ?? {}));
  const steps = new Map(entries);
  if (steps.size !== entries.length) throw new Error("同じ種類を送る領域が 2 つある");
  const missing = [...DUE_KINDS].filter((kind) => !steps.has(kind));
  if (missing.length > 0) throw new Error(`送る手順の無い種類: ${missing.join("・")}`);
  return Object.fromEntries(steps);
}
