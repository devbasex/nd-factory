// 画面の配信の既定の振る舞いに viewer request で結ぶ CloudFront Function のコード（決定 141・#177）。
// path の最後の / より後ろに . が無いリクエストだけを /index.html に書き換え、ほかのフィールドは触らない。
// ES5.1 の範囲で書く（var と function だけを使う）。単体テスト（infra/test/web-rewrite.test.ts）が同じ文字列を評価する
export const WEB_REWRITE_CODE = `function handler(event) {
  var request = event.request;
  var uri = request.uri;
  if (uri.lastIndexOf(".") < uri.lastIndexOf("/")) {
    request.uri = "/index.html";
  }
  return request;
}
`;
