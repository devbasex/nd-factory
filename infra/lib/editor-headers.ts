import { editorPageCsp } from "@nd-factory/contracts/web-config";

// エディターのオリジンの配信に viewer response で結ぶ CloudFront Function のコード（docs/nd-factory/detail/session-editor.md の「エディターのページ」）。
// 読み込むページ・スクリプト・Service Worker の応答に、CSP（接続先は中継と Open VSX、枠に入れてよいのはフロントのオリジンだけ）と
// Referrer-Policy を付ける。ES5.1 の範囲で書く。値は反映のときに決まる（フロントのオリジンと中継の URL はトークンのまま埋める）。
// 単体テスト（infra/test/editor-headers.test.ts）が同じ文字列を評価する
export function editorHeadersCode(origins: { readonly appOrigin: string; readonly relayUrl: string }): string {
  return `function handler(event) {
  var headers = event.response.headers;
  headers["content-security-policy"] = { value: ${JSON.stringify(editorPageCsp(origins))} };
  headers["referrer-policy"] = { value: "no-referrer" };
  headers["x-content-type-options"] = { value: "nosniff" };
  return event.response;
}
`;
}
