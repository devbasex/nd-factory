/**
 * AI が操作できるタブで、アイコンに印（「AI」の文字と、重ねたときの説明）を出すか消す。つなぐ処理がまだ無いので、どこからも呼ばない。
 * Chrome は、タブが別のページへ移ると印を消す。つなぐ処理は、移った後にもう一度呼ぶ。
 * e2e がこの関数だけを Chromium の中で動かすので、外の名前を使わない
 */
export async function showOperating(tabId: number, operating: boolean): Promise<void> {
  await chrome.action.setBadgeBackgroundColor({ tabId, color: "#1d4ed8" });
  await chrome.action.setBadgeTextColor({ tabId, color: "#ffffff" });
  await chrome.action.setBadgeText({ tabId, text: operating ? "AI" : "" });
  await chrome.action.setTitle({ tabId, title: chrome.i18n.getMessage(operating ? "operating" : "name") });
}
