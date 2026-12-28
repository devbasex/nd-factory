// 手元のマシン向けの HTTP のルートと、nd ランタイムが送る要求・応答の形の入口（オーガナイザーのルートは organizers.ts）。
// どの行（行の作り手 self）も操作の表の入力と結果の形を決めない。nd ランタイムのリクエストは dispatch を通らず、操作の表の「要素の配列」の決まり（I12）に
// 当てはまらないので、要求・応答・メタデータ・WebSocket の通知の形は、machine/ の zod の値として別に持つ
// （docs/nd-factory/detail/machine-conversations.md の「会話ログの照合」）
//
// 足すときはファイルを 1 つ置いて npm run generate を打つ。ここと、ほかの領域のファイルは変えない（#2852）
// - 領域: machine/<領域>.ts。操作があれば <領域の大文字>_OPERATIONS に並べる
// - nd ランタイムが使える機能: data/runtime-features/<名前>.json。nd ランタイムが扱えるようにする変更で足す。
//   announced が false の名前は、nd ランタイムが知らせず（RUNTIME_FEATURES に入らない）、API が見る名前（RuntimeFeature）にだけ入る。先に名前だけを足すときに使う

export * from "./machine-endpoint.generated.ts";
