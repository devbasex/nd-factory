// エディターのオリジンの配信に viewer response で結ぶ CloudFront Function のコード。配信は何も載せておらず、資源を消すときに一緒に消す
// （docs/nd-factory/detail/session-editor.md の「残る作業」）。それまで、反映済みの関数と同じ中身を保つ。
// 応答に、CSP（接続先は中継と Open VSX、枠に入れてよいのはフロントのオリジンだけ）と Referrer-Policy を付ける。ES5.1 の範囲で書く。
// 値は反映のときに決まる（フロントのオリジンと中継の URL はトークンのまま埋める）。単体テスト（infra/test/editor-headers.test.ts）が同じ文字列を評価する
export function editorHeadersCode(origins: { readonly appOrigin: string; readonly relayUrl: string }): string {
  const csp = [
    "default-src 'none'",
    "script-src 'self'",
    `connect-src 'self' ${origins.relayUrl} https://open-vsx.org`,
    "frame-src 'self'",
    "worker-src 'self'",
    `frame-ancestors ${origins.appOrigin}`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
  return `function handler(event) {
  var headers = event.response.headers;
  headers["content-security-policy"] = { value: ${JSON.stringify(csp)} };
  headers["referrer-policy"] = { value: "no-referrer" };
  headers["x-content-type-options"] = { value: "nosniff" };
  return event.response;
}
`;
}
