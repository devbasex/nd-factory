// 見せるサービスのバージョンとコミットの番号。起動のときに config.json の service_version（`2026.12.16-2230+0123456789ab` の形）を覚える（boot.ts）。
// ビルドに埋めないので、番号だけが変わる反映では、フロントの配布物の中身が変わらない
let current: string | undefined;

export function rememberServiceVersion(value: string | undefined): void {
  current = value;
}

/** 番号の無い config.json で起動したか、起動の前なら null */
export function serviceVersion(): { version: string; commit: string } | null {
  if (current === undefined) return null;
  const [version = "", commit = ""] = current.split("+");
  return { version, commit };
}
