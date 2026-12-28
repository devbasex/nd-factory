/** 文言。Chrome が、その言語の _locales/ から選ぶ */
export const text = (key: string): string => chrome.i18n.getMessage(key);

/** 窓の言語と、`data-message` を付けた所の文言を入れる */
export function localize(): void {
  document.documentElement.lang = text("language");
  for (const element of document.querySelectorAll<HTMLElement>("[data-message]")) {
    element.textContent = text(element.dataset.message ?? "");
  }
}
