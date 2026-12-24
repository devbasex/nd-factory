// アイコンの窓。文言は Chrome が、その言語の _locales/ から選ぶ
document.documentElement.lang = chrome.i18n.getMessage("language");
for (const element of document.querySelectorAll<HTMLElement>("[data-message]")) {
  element.textContent = chrome.i18n.getMessage(element.dataset.message ?? "");
}

export {};
