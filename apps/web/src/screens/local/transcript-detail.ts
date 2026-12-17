import { createContext, useState } from "react";

// 会話の流れに、内部の行と本文のある思考も出すか（docs/nd-factory/detail/local-conversation.md の「内部の行と思考」）。既定は出さない。
// 端末ごとの見え方だけの値で秘密を含まないので、補助パネルの幅と同じく localStorage に置き、サインアウトでも消さない

/** @internal */
export const TRANSCRIPT_DETAIL_KEY = "nd-transcript-detail";

/** 会話の画面が選んだ切り替え。サブエージェントの会話も同じ切り替えで描く */
export const TranscriptDetailContext = createContext(false);

function savedDetail(): boolean {
  try {
    return window.localStorage.getItem(TRANSCRIPT_DETAIL_KEY) === "true";
  } catch {
    return false;
  }
}

/** 覚えた切り替えと、切り替えて覚える関数 */
export function useTranscriptDetail(): { detail: boolean; setDetail: (detail: boolean) => void } {
  const [detail, setDetail] = useState(savedDetail);
  return {
    detail,
    setDetail: (next) => {
      setDetail(next);
      try {
        window.localStorage.setItem(TRANSCRIPT_DETAIL_KEY, String(next));
      } catch {
        // 書けない端末（プライベートの窓など）では、開いている間だけ覚える
      }
    },
  };
}
