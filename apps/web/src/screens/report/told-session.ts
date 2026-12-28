import { containerKey } from "../local/session-list.ts";

// 問題を前に伝えたセッション。次に伝えるとき、初めから選んでおく。このブラウザーにだけ、ID だけを置き、サインアウトで消す

const TOLD_KEY = "nd.report-told";

type Place = { machine_id: string; container_id: string };

/** セッションを指す鍵。中継が会話を切り替えても、同じセッションなら変わらない */
export const reportKey = ({ machine_id, container_id }: Place): string => containerKey({ machine_id, session_id: container_id });

export function readToldSession(storage: Pick<Storage, "getItem">): string | null {
  try {
    return storage.getItem(TOLD_KEY);
  } catch {
    return null;
  }
}

export function rememberToldSession(storage: Pick<Storage, "setItem">, key: string): void {
  try {
    storage.setItem(TOLD_KEY, key);
  } catch {
    // 置けなければ、次も本人が選ぶ
  }
}

/** サインアウトで消す */
export const forgetToldSession = (storage: Pick<Storage, "removeItem">): void => storage.removeItem(TOLD_KEY);
