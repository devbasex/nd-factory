import { createContext } from "react";
import { useRememberedFlag } from "./remembered-flag.ts";

// 会話の流れに、内部の行と本文のある思考も出すか（docs/nd-factory/detail/local-conversation.md の「内部の行と思考」）。既定は出さない

const TRANSCRIPT_DETAIL_KEY = "nd-transcript-detail";

/** 会話のページが選んだ切り替え。サブエージェントの会話も同じ切り替えで描く */
export const TranscriptDetailContext = createContext(false);

/** 覚えた切り替えと、切り替えて覚える関数 */
export function useTranscriptDetail(): { detail: boolean; setDetail: (detail: boolean) => void } {
  const [detail, setDetail] = useRememberedFlag(TRANSCRIPT_DETAIL_KEY);
  return { detail, setDetail };
}
