// nd-factory の印のヘッダー。フロントの配信と API の応答に付ける。手元の Chrome の拡張機能が、足していない別の環境の
// nd-factory のページを見分けて操作しないために使う（docs/nd-factory/detail/browser-extension.md の「nd-factory のページの扱い」）。
// もう開いているページは、フロントの HTML にある同じ名前の meta（apps/web/index.html）で見分ける
export const ND_FACTORY_APP_HEADER = "nd-factory-app";
export const ND_FACTORY_APP_VALUE = "1";

// 手元の Chrome の拡張機能が、つないで操作しているタブの要求に付ける印のヘッダー。値は接続の ID（bcn_…）。
// API は、この印のある本人の要求を、ミッションの証明と同じに扱う（docs/nd-factory/mission-freedom.md の「手元の Chrome で開いた nd-factory」）
export const AGENT_CONNECTION_HEADER = "nd-agent-connection";
