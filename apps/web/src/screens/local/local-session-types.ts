import type { RefObject } from "react";
import type { ListRow, RouteClient } from "../../app/operations.ts";
import type { UseTranscript } from "../../transcript/use-transcript.ts";
import type { ForegroundPolling } from "../shared/foreground-polling.ts";
import type { LocalInput } from "./question-answer.tsx";

// 手元の会話のページ（local-session.tsx）を分けた部品が分け合う型

export type MachineRow = ListRow<"machines.list">;
export type SessionRow = ListRow<"local_sessions.list">;
export type ContainerRow = ListRow<"session_containers.list">;
export type LocalClient = RouteClient<"R17">;

/** 会話 1 つを指す、書き込みの宛先 */
export type TalkIds = { machine_id: string; container_id: string; session_id: string };

/** 会話の読み出し。session は、中継が切り替えた後の今の会話の行 */
export type TalkRead = {
  transcript: UseTranscript;
  machine: MachineRow | null;
  session: SessionRow | null;
  branch: string | null;
  inputs: readonly LocalInput[];
  readInputs: () => Promise<void>;
  agents: readonly SessionRow[];
  // サブエージェントの会話を上限で切って届かなかった残りの数。読んだ会話（切り替わる前の会話を含む）の合計で、切っていなければ 0
  agentsRemaining: number;
  status: "loading" | "ready" | "notFound";
  olderMore: boolean;
  olderFailed: boolean;
  // 端末のキャッシュを調べ終えたか
  cacheChecked: boolean;
  readAt: number | null;
  polling: ForegroundPolling;
  // 流れの末尾に付いているか。流れが書き、読み出しが見る
  atEnd: RefObject<boolean>;
  // ahead は、押したのでなく、上端に近づいたための読み足しか
  loadOlder: (ahead?: boolean) => Promise<void>;
  loadNewer: () => Promise<void>;
  backToLatest: () => Promise<void>;
  retry: () => Promise<void>;
};
