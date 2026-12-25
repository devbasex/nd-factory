// アプリの窓（docs/nd-factory/detail/web-app-window.md）

/** アプリの窓で開いているか */
export const APP_WINDOW_MEDIA = "(display-mode: standalone)";

/**
 * アプリの窓から、nd-factory のページをブラウザーのタブで開く。範囲（scope）の中の URL を直に開くと、`noopener` の有無によらず、Chrome は別のアプリの窓で開く。
 * 範囲に入らない空のタブはブラウザーのタブで開き、開いた後の移動ではアプリへ移らないので、先に空のタブを開いてから移す（web-app-window.md の「アプリの窓からブラウザーのタブで開く」）
 */
export function openInBrowserTab(path: string): void {
  const tab = window.open("about:blank");
  if (tab === null) return;
  tab.opener = null;
  tab.location.replace(new URL(path, location.origin).href);
}
