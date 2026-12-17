import { ORIGIN_MOVED_QUERY } from "@nd-factory/contracts/web-config";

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

// nd ランタイムの配布物の置き場。登録済みの PC が古い URL の配布物を読めるよう、移しの対象から外す
const DOWNLOADS_PATH = "/downloads/";

// 設定に domain を書いた設置の関数のコード（#693）。独自のドメインと違う名前（CloudFront の既定の名前）で開いた要求は、
// パスとクエリを保って独自のドメインの URL へ移す（302。domain を外して戻したとき、ブラウザが移し先を覚えたままにならない）。
// 移した要求のクエリの末尾には印（ORIGIN_MOVED_QUERY）を付け、画面が URL の変わった知らせを出す（#718）。
// 配布物のパスは移さずに返す。独自のドメインで開いた要求は WEB_REWRITE_CODE と同じに書き換える。
// クエリは CloudFront が渡す形（符号化したままの値）を並べ直す
export function webMoveCode(domain: string): string {
  const host = JSON.stringify(domain);
  return `function query(qs) {
  var parts = [];
  for (var name in qs) {
    var item = qs[name];
    var values = item.multiValue ? item.multiValue : [item];
    for (var i = 0; i < values.length; i++) {
      parts.push(values[i].value === "" ? name : name + "=" + values[i].value);
    }
  }
  parts.push(${JSON.stringify(`${ORIGIN_MOVED_QUERY}=1`)});
  return "?" + parts.join("&");
}
function handler(event) {
  var request = event.request;
  var uri = request.uri;
  var host = request.headers.host ? request.headers.host.value.toLowerCase() : "";
  if (host !== ${host} && uri.indexOf(${JSON.stringify(DOWNLOADS_PATH)}) !== 0) {
    return { statusCode: 302, statusDescription: "Found", headers: { location: { value: "https://" + ${host} + uri + query(request.querystring) } } };
  }
  if (uri.lastIndexOf(".") < uri.lastIndexOf("/")) {
    request.uri = "/index.html";
  }
  return request;
}
`;
}
