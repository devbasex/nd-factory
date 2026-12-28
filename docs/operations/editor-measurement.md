# 軽いエディターの候補の測り方

[セッションのエディター](../nd-factory/detail/session-editor.md#候補を測った値) の値を測り直すための手順である（2026-12-20、#1590）。フロントの候補ごとに、本物のブラウザーで同じ操作を流し、時間・通信・メモリを測る。AWS の資源は使わない。合否には使わず、案を比べるための値である。

試作のコードは本体に使わないのでリポジトリに残していない。下の決まりのとおりに作れば、同じ値が測れる。表の code-server の 2 つの欄は、やめる前の形と比べた記録で、測り直さない。

## 用意するもの

| もの | 版・値 |
| --- | --- |
| Docker | 29 以降 |
| Node.js | 24 以降。このリポジトリの `npm ci` で入る `ws` と `playwright` を使う |
| ブラウザー | Playwright の Chromium（ヘッドレス） |
| フロントの候補 | `codemirror` 6.0.2（`@codemirror/view` 6.44.3・`@codemirror/language-data` 6.5.2）、`monaco-editor` 0.58.0、`@codingame/monaco-vscode-api` 41.0.0（作業台・ファイル・エクスプローラー・検索・Ctrl+P・配色・TextMate・キー・言語・設定の部品と、配色・TypeScript・Markdown の既定の拡張機能）。Vite 8 で束ねる |
| 作業場所 | このリポジトリの `git archive HEAD`（1,769 ファイル・37 MB）に、5 MB のテキストのファイル `big.ts`（`export const valueN = { id: N, name: "item-…", flag: … };` を 5,242,880 バイトまで並べたもの）と `small.txt`（`hello`）を置く |

## 手順

1. セッションのコンテナと同じ決まり（管理者でない利用者・`--cap-drop ALL`・`no-new-privileges`・ポートを公開しない）でコンテナを動かし、作業場所を写す。1 回測るごとに起動し直し、`small.txt` を戻す

   ```sh
   docker run -d --name nd-editor-measure --init --user node --cap-drop ALL \
     --security-opt no-new-privileges --memory 4g -e HOME=/home/node \
     node:24-bookworm-slim sleep infinity
   git archive HEAD | docker exec -i --user node nd-editor-measure sh -c 'mkdir -p ~/work && tar xf - -C ~/work'
   ```

2. 手元の小さなサーバーが束ねたファイルを gzip で配り、WebSocket の `/fs` を `docker exec -i` の 1 本の標準入出力でコンテナの中のプログラムへ運ぶ。コンテナの中のプログラムは、1 行の JSON で一覧・読む（中身と SHA-256）・書く（読んだときの SHA-256 が合うときだけ）・名前の検索・中身の検索を受け、作業場所の外のパスを断る。3 つの候補で、ツリー・Ctrl+P・中身の検索・タブの未保存の印は同じ形に作る（monaco-vscode-api は VS Code の作業台のものを使う）
3. Playwright で 1280 × 800 のページを開き、下の表の操作を順に流す。時間は、操作の直前から、終わりの判定が通るまでを `requestAnimationFrame` ごとに見て測る。操作の後は 2.5 秒待ってから（開くの後は 8 秒）、通信の量を読む
4. メモリは、開いた後と、操作の後に `infra/lib/naming.ts` を開いて 12 秒待った後に読む。コンテナはコンテナの中の全プロセスの `/proc/<pid>/smaps_rollup` の PSS の和、ブラウザーは Chromium の本体とその子の全プロセスの PSS の和である。`docker stats` の値はファイルのキャッシュを含んで動かない値になるので使わない
5. 遅れを置く回は、手元のサーバーが `/fs` の通ごとに 80 ミリ秒待ってから渡す
6. 候補を Monaco・monaco-vscode-api・CodeMirror 6 の順に 1 回ずつ流し、3 周して中央値を取る。終わったらコンテナ（`docker rm -f nd-editor-measure`）と手元のファイルを消す

| 操作 | すること | 終わりの判定 |
| --- | --- | --- |
| 開く | ページを開く | ツリーに行が出る |
| ツリーのフォルダーを開く | `infra` の行を押す | 2 段目の行が出る |
| 小さいファイルを開く | Ctrl+P で `AGENTS.md` を開く（時間は Enter から） | 本文に `AGENTS.md` が出る |
| 5 MB のファイルを開く | Ctrl+P で `big.ts` を開く（時間は Enter から） | 本文に `value0` が出る |
| 保存 | `small.txt` を開き、`edited ` と打って Ctrl+S | タブの未保存の印が消える。コンテナの中のファイルに `edited` があることも確かめる |
| 検索 | 中身の検索で `resourceNameOf` を探す | 結果の数が出る |

monaco-vscode-api は Ctrl+P が開かないので、ツリーの行を押して開き、検索を飛ばす。
