import { createRelayWebSocket, FRAME_LINK_KEY, type FrameLink } from "./relay-websocket.ts";

// VS Code の画面（/w/<リンク>/ の下）の頭で、VS Code のスクリプトより先に動く。Service Worker が code-server の HTML に差し込む。
// WebSocket を、親の読み込むページ（同じオリジン）の中継に載せるものへ置き換える

const parentLink = (): FrameLink | null => {
  try {
    if (window.parent === window || window.parent.location.origin !== window.location.origin) return null;
    return ((window.parent as unknown as Record<string, unknown>)[FRAME_LINK_KEY] as FrameLink | undefined) ?? null;
  } catch {
    return null;
  }
};

window.WebSocket = createRelayWebSocket(parentLink);
