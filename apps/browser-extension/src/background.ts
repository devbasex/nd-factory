import { type ConnectionAnswer, connectionRequest, type ExtensionAnswer, type ExtensionReload, type ExtensionRequest } from "@nd-factory/contracts/browser-extension";
import { addedChanged, disconnect, isConnected, pageClosed, receive, settled, watchConnection } from "./connection.ts";
import { readCookies } from "./cookies.ts";
import { publicKey, signConnection } from "./keys.ts";
import { addedOrigins, originOf, originPattern, singleOrigins } from "./origin.ts";
import { forget, isAllowed } from "./ranges.ts";
import { serveScopeWindow } from "./scope-window.ts";
import { serial } from "./serial.ts";

// 足したオリジンにだけ、やり取りのスクリプト（page.ts）を差し込む。足したオリジンの正本は Chrome の許可で、写しを持たない。
// 許可の窓が開くとアイコンの窓は閉じるので、足した後の処理は窓でなくここで行う
const PAGE_SCRIPT = "page.js";

// 続けて呼ばれても、登録し直しを 1 つずつ行う
const sync = serial(async () => {
  const matches = singleOrigins((await chrome.permissions.getAll()).origins);
  await chrome.scripting.unregisterContentScripts();
  // ページのスクリプトより先に差し込む
  if (matches.length > 0) await chrome.scripting.registerContentScripts([{ id: "page", matches, js: [PAGE_SCRIPT], runAt: "document_start" }]);
});

/** 登録は次に開くページから効くので、もう開いているページには直に差し込む */
async function injectOpened(url: string[]): Promise<void> {
  if (url.length === 0) return;
  const tabs = await chrome.tabs.query({ url });
  await Promise.allSettled(tabs.flatMap(({ id }) => (id === undefined ? [] : chrome.scripting.executeScript({ target: { tabId: id }, files: [PAGE_SCRIPT] }))));
}

// 登録は、拡張機能を更新すると消える。開いているページに残った前のスクリプトは話せないので、差し込み直す
chrome.runtime.onInstalled.addListener(() => Promise.all([sync(), publicKey(), chrome.permissions.getAll().then(({ origins }) => injectOpened(singleOrigins(origins)))]));
chrome.permissions.onRemoved.addListener(async ({ origins }) => {
  // 足し直したときは、もう一度許す
  await Promise.all([sync(), addedChanged(), ...singleOrigins(origins).map((pattern) => forget(originOf(pattern)))]);
});
chrome.permissions.onAdded.addListener(async ({ origins }) => {
  await Promise.all([sync(), addedChanged()]);
  await injectOpened(singleOrigins(origins));
});

/** 許可を外した後も、開いたままのページにはスクリプトが残るので、求められるたびに Chrome の許可と照らす */
const isAdded = async (origin: string | undefined): Promise<boolean> => originPattern(origin) !== undefined && (await addedOrigins()).includes(new URL(origin!).origin);

let reloading = false;
/** フォルダーのファイルが新しくなっていれば、読み込み直す。つないでいる間は、切れるまで待つ */
async function reload(): Promise<ExtensionReload["when"]> {
  // Chrome は、フォルダーから読み込んだ拡張機能のファイルを、求めるたびにフォルダーから読む
  // eslint-disable-next-line no-restricted-globals -- 外部ではなく、拡張機能の自分のファイルを読む
  const written = (await (await fetch(chrome.runtime.getURL("manifest.json"), { cache: "no-store" })).json()) as { version: string };
  if (written.version === chrome.runtime.getManifest().version) return "unchanged";
  const when = isConnected() ? "disconnected" : "now";
  if (!reloading) {
    reloading = true;
    void settled().then(() => chrome.runtime.reload());
  }
  return when;
}

/** 足したオリジンのページの求めに答える */
async function answerTo(request: ExtensionRequest, { origin, tab }: chrome.runtime.MessageSender): Promise<ExtensionAnswer | undefined> {
  if (origin === undefined || !(await isAdded(origin))) return undefined;
  if (request.type === "nd-extension:allowed-request") return { type: "nd-extension:allowed", all_sites: await isAllowed(origin) };
  if (request.type === "nd-extension:reload-request") return { type: "nd-extension:reload", when: await reload() };
  if (request.type === "nd-extension:cookies-request") return await readCookies(request.connector, tab?.id);
  return { type: "nd-extension:public-key", public_key: await publicKey() };
}

// 送ってくるのは page.ts だけである。ほかの拡張機能とページからは、ここに届かない
chrome.runtime.onMessage.addListener((request: ExtensionRequest, sender, answer) => {
  answerTo(request, sender).then(answer, (error: unknown) => {
    answer();
    // Chrome の拡張機能のエラーの一覧に残す
    throw error;
  });
  // 答えを後から返す
  return true;
});

/** 足した nd-factory のページとつなぐ口。署名・つなぐ・頼む・切るの通が届く */
function servePage(port: chrome.runtime.Port, origin: string): void {
  port.onMessage.addListener((message: { connection_id?: unknown; channel?: unknown }) => {
    const read = connectionRequest.safeParse(message);
    if (!read.success) {
      // 形の合わない頼み。番号が読めれば、断ったことを返す
      port.postMessage({ type: "nd-extension:reply", connection_id: message.connection_id, channel: message.channel, reply: { ok: false, error: "invalid" } });
      return;
    }
    const request = read.data;
    if (request.type !== "nd-extension:signature-request") return receive(port, origin, request);
    void isAdded(origin).then(async (added) => {
      if (!added) return;
      const { connection_id, challenge } = request;
      port.postMessage({ type: "nd-extension:signature", connection_id, signature: await signConnection(origin, connection_id, challenge) } satisfies ConnectionAnswer);
    });
  });
  port.onDisconnect.addListener(() => pageClosed(port));
}

/** アイコンの窓。つないでいるかを渡し、「切断」を受ける */
function servePopup(port: chrome.runtime.Port): void {
  const show = () => port.postMessage(isConnected());
  port.onDisconnect.addListener(watchConnection(show));
  port.onMessage.addListener(() => disconnect("icon"));
  show();
}

// 名前は送る側が決めるので、拡張機能の窓かどうかは Chrome が知らせるオリジンで見分ける
chrome.runtime.onConnect.addListener((port) => {
  const origin = port.sender?.origin;
  if (origin === undefined) return port.disconnect();
  if (origin !== location.origin) return servePage(port, origin);
  if (port.name === "scope") serveScopeWindow(port);
  else servePopup(port);
});
