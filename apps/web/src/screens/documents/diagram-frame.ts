import mermaidUrl from "mermaid/dist/mermaid.min.js?url";

// mermaid の図を、フロントと別の origin の枠の中で描き、できた SVG だけを受け取る（docs/nd-factory/detail/documents.md の「mermaid の図」）。
// 文書の文字から SVG を作るので、mermaid の欠陥があっても、フロントの Cookie・ストレージ・API に届かないようにする

export type DiagramResult = { kind: "drawn"; svg: string; width: number; height: number } | { kind: "failed"; reason: "syntax" | "timeout" | "unavailable"; detail?: string };
export type DiagramRenderer = { render(source: string, dark: boolean): Promise<DiagramResult>; dispose(): void };

const RENDER_TIMEOUT_MS = 10_000;
// 部品（gzip で約 1.7 MB）を読み込むまで
const LOAD_TIMEOUT_MS = 30_000;

// 枠の中で動くコード。図のラベルを HTML にしない。画像として出す SVG の中の HTML は、ブラウザーによって描かれない
const DRIVER = `
const send = (message) => parent.postMessage(message, "*");
if (typeof mermaid === "undefined") send({ ready: false });
else {
  addEventListener("message", async (event) => {
    if (event.source !== parent) return;
    const { id, source, dark } = event.data;
    try {
      mermaid.initialize({ startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true, htmlLabels: false, flowchart: { htmlLabels: false }, theme: dark ? "dark" : "default" });
      const { svg } = await mermaid.render("diagram-" + id, source);
      const host = document.createElement("div");
      host.innerHTML = svg;
      const drawn = host.querySelector("svg");
      const { width, height } = drawn.viewBox.baseVal;
      drawn.setAttribute("width", width);
      drawn.setAttribute("height", height);
      drawn.style.maxWidth = "";
      send({ id, svg: new XMLSerializer().serializeToString(drawn), width, height });
    } catch (error) {
      send({ id, error: String((error && error.message) || error) });
    }
  });
  send({ ready: true });
}
`;

function frameDocument(nonce: string): string {
  const url = new URL(mermaidUrl, window.location.href).href;
  const policy = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data:; font-src data:`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"></head><body><script nonce="${nonce}" src="${url}"></script><script nonce="${nonce}">${DRIVER}</script></body></html>`;
}

type Reply = { ready?: unknown; id?: unknown; svg?: unknown; width?: unknown; height?: unknown; error?: unknown };

function resultOf({ svg, width, height, error }: Reply): DiagramResult {
  if (typeof svg === "string" && Number(width) > 0 && Number(height) > 0) return { kind: "drawn", svg, width: Number(width), height: Number(height) };
  return { kind: "failed", reason: "syntax", ...(typeof error === "string" ? { detail: error.slice(0, 1000) } : {}) };
}

// 1 つの枠を、文書の図が順に使う。時間切れの枠は、中が止まっているかもしれないので捨てて作り直す
export function createDiagramRenderer(): DiagramRenderer {
  let frame: { element: HTMLIFrameElement; ready: Promise<boolean> } | null = null;
  let last: Promise<unknown> = Promise.resolve();
  let nextId = 0;
  const disposed = new AbortController();

  // タブが見えるまで待つ。見えないタブで描いた図が 16 px に縮んだことがある（#739）。捨てられたら待つのをやめる
  const shown = (): Promise<void> =>
    new Promise((resolve) => {
      const look = () => {
        if (document.visibilityState !== "visible" && !disposed.signal.aborted) return;
        document.removeEventListener("visibilitychange", look);
        disposed.signal.removeEventListener("abort", look);
        resolve();
      };
      document.addEventListener("visibilitychange", look);
      disposed.signal.addEventListener("abort", look);
      look();
    });

  const close = () => {
    frame?.element.remove();
    frame = null;
  };

  // 枠からの知らせを、条件に合うものが届くまで待つ。時間切れは null
  const waitFor = (element: HTMLIFrameElement, wanted: (reply: Reply) => boolean, ms: number): Promise<Reply | null> =>
    new Promise((resolve) => {
      const done = (reply: Reply | null) => {
        window.removeEventListener("message", listen);
        window.clearTimeout(timer);
        resolve(reply);
      };
      const listen = (event: MessageEvent) => {
        // 別の origin の枠なので origin は "null" になる。送り主がこの枠であることだけを見る
        if (event.source !== element.contentWindow || event.data === null || typeof event.data !== "object") return;
        if (wanted(event.data as Reply)) done(event.data as Reply);
      };
      const timer = window.setTimeout(() => done(null), ms);
      window.addEventListener("message", listen);
    });

  const opened = () => {
    if (frame !== null) return frame;
    const element = document.createElement("iframe");
    element.setAttribute("sandbox", "allow-scripts");
    element.setAttribute("aria-hidden", "true");
    element.tabIndex = -1;
    element.className = "nd-docs-frame";
    // eslint-disable-next-line no-restricted-properties -- CSP の nonce は ID でないため、横断の部品を通さない
    element.srcdoc = frameDocument(crypto.getRandomValues(new Uint32Array(4)).join(""));
    const ready = waitFor(element, (reply) => reply.ready !== undefined, LOAD_TIMEOUT_MS).then((reply) => reply?.ready === true);
    document.body.append(element);
    frame = { element, ready };
    return frame;
  };

  const draw = async (source: string, dark: boolean): Promise<DiagramResult> => {
    await shown();
    if (disposed.signal.aborted) return { kind: "failed", reason: "unavailable" };
    const { element, ready } = opened();
    if (!(await ready)) {
      close();
      return { kind: "failed", reason: "unavailable" };
    }
    // 部品を読み込む間に背面へ回ることがある
    await shown();
    if (disposed.signal.aborted) return { kind: "failed", reason: "unavailable" };
    const id = (nextId += 1);
    const answer = waitFor(element, (reply) => reply.id === id, RENDER_TIMEOUT_MS);
    element.contentWindow?.postMessage({ id, source, dark }, "*");
    const reply = await answer;
    if (reply !== null) return resultOf(reply);
    close();
    return { kind: "failed", reason: "timeout" };
  };

  return {
    render(source, dark) {
      const result = last.then(() => draw(source, dark));
      last = result;
      return result;
    },
    dispose() {
      disposed.abort();
      close();
    },
  };
}
