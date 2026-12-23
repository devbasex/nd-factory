// 開いているフロントの、サービスのバージョンとコミットの番号。Vite が組み立てのときに `2026.12.16-2230+0123456789ab` の形で埋める（vite.config.ts）。
// API の値でなくフロントに埋めた値を出すので、前のページが端末に残っていれば、前のバージョンが出る
declare const __ND_SERVICE_VERSION__: string | undefined;

export function serviceVersion(): { version: string; commit: string } | null {
  if (typeof __ND_SERVICE_VERSION__ !== "string") return null;
  const [version = "", commit = ""] = __ND_SERVICE_VERSION__.split("+");
  return { version, commit };
}
