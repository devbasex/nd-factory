// 足したオリジンのページに差し込むスクリプト。今は、差し込まれたことをページの印で示すだけである。
// 1 つのページに 2 回差し込まれることがある。Chrome はモジュールとして読まないので、import を書かない
document.documentElement.dataset.ndBrowserExtension = chrome.runtime.getManifest().version;

export {};
