import type { ExtensionAnswer } from "@nd-factory/contracts/browser-extension";
import { publicKey } from "./keys.ts";
import { originPattern } from "./origin.ts";

// 足したオリジンにだけ、やり取りのスクリプト（page.ts）を差し込む。足したオリジンの正本は Chrome の許可で、写しを持たない。
// 許可の窓が開くとアイコンの窓は閉じるので、足した後の処理は窓でなくここで行う
const PAGE_SCRIPT = "page.js";

/** 1 つのオリジンだけに当たる許可を選ぶ。Chrome の設定で広い許可（`https://*` など）が付いても、差し込む先を広げない */
const addedOrigins = (origins: string[] = []) => origins.filter((origin) => originPattern(origin) === origin);

async function register(): Promise<void> {
  const matches = addedOrigins((await chrome.permissions.getAll()).origins);
  await chrome.scripting.unregisterContentScripts();
  // ページのスクリプトより先に差し込む
  if (matches.length > 0) await chrome.scripting.registerContentScripts([{ id: "page", matches, js: [PAGE_SCRIPT], runAt: "document_start" }]);
}

// 続けて呼ばれても、登録し直しを 1 つずつ行う
let last = Promise.resolve();
const sync = () => (last = last.then(register, register));

// 登録は、拡張機能を更新すると消える
chrome.runtime.onInstalled.addListener(() => Promise.all([sync(), publicKey()]));
chrome.permissions.onRemoved.addListener(sync);
chrome.permissions.onAdded.addListener(async ({ origins }) => {
  await sync();
  // 登録は次に開くページから効くので、もう開いているページには直に差し込む
  const url = addedOrigins(origins);
  if (url.length === 0) return;
  const tabs = await chrome.tabs.query({ url });
  await Promise.allSettled(tabs.flatMap(({ id }) => (id === undefined ? [] : chrome.scripting.executeScript({ target: { tabId: id }, files: [PAGE_SCRIPT] }))));
});

/** 公開鍵を渡す答え。許可を外した後も、開いたままのページにはスクリプトが残るので、求められるたびに Chrome の許可と照らす */
async function answerTo(origin: string | undefined): Promise<ExtensionAnswer | undefined> {
  const pattern = originPattern(origin);
  if (pattern === undefined || !addedOrigins((await chrome.permissions.getAll()).origins).includes(pattern)) return undefined;
  return { type: "nd-extension:public-key", public_key: await publicKey() };
}

// 送ってくるのは page.ts だけで、求めるのも公開鍵だけである。ほかの拡張機能とページからは、ここに届かない
chrome.runtime.onMessage.addListener((_request, { origin }, answer) => {
  answerTo(origin).then(answer, (error: unknown) => {
    answer();
    // Chrome の拡張機能のエラーの一覧に残す
    throw error;
  });
  // 答えを後から返す
  return true;
});
