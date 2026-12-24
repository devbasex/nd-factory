// 範囲を許す窓（scope.html）を出し、本人の答えを待つ。フロントのページは、この窓に触れない

/** 窓に出すもの。`locked` は、頼まれたが許せないオリジン。`adding` は、つないだ後に足すとき */
export type ScopeQuestion = { page: string; origins: string[]; locked: string[]; adding: boolean };

let open: { question: ScopeQuestion; answer: (allowed: boolean) => void } | undefined;

/** 窓からの接続に、出すものを渡して答えを受ける */
export function serveScopeWindow(port: chrome.runtime.Port): void {
  const asked = open;
  if (asked === undefined) return port.disconnect();
  port.onMessage.addListener((allowed: unknown) => asked.answer(allowed === true));
  port.postMessage(asked.question);
}

/** 本人が許したら true。断るか、窓を閉じるか、`signal` で取りやめれば false */
export async function askScope(question: ScopeQuestion, signal: AbortSignal): Promise<boolean> {
  let windowId: number | undefined;
  let resolve: (allowed: boolean) => void = () => undefined;
  const answered = new Promise<boolean>((done) => (resolve = done));
  open = { question, answer: resolve };
  const closed = (id: number) => id === windowId && resolve(false);
  const cancel = () => resolve(false);
  chrome.windows.onRemoved.addListener(closed);
  signal.addEventListener("abort", cancel);
  try {
    if (signal.aborted) return false;
    windowId = (await chrome.windows.create({ url: "scope.html", type: "popup", width: 440, height: 480 }))?.id;
    return await answered;
  } finally {
    open = undefined;
    signal.removeEventListener("abort", cancel);
    chrome.windows.onRemoved.removeListener(closed);
    // 本人が閉じた後は、もう無い
    if (windowId !== undefined) await chrome.windows.remove(windowId).catch(() => undefined);
  }
}
