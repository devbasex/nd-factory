import { originPattern } from "./origin.ts";

// アイコンの窓。文言は Chrome が、その言語の _locales/ から選ぶ
const text = (key: string) => chrome.i18n.getMessage(key);
document.documentElement.lang = text("language");
for (const element of document.querySelectorAll<HTMLElement>("[data-message]")) {
  element.textContent = text(element.dataset.message ?? "");
}

const use = document.querySelector<HTMLButtonElement>("#use")!;
const state = document.querySelector<HTMLElement>("#state")!;

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const pattern = originPattern(tab?.url);

function show(added: boolean): void {
  use.hidden = added;
  use.disabled = pattern === undefined;
  state.textContent = added ? text("added") : pattern === undefined ? text("unusable") : "";
}

show(pattern !== undefined && (await chrome.permissions.contains({ origins: [pattern] })));
use.addEventListener("click", async () => {
  if (pattern !== undefined) show(await chrome.permissions.request({ origins: [pattern] }));
});
