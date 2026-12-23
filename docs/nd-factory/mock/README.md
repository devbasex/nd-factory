# 画面のモック

チャットモードの画面を作るときは [ui-v12/](ui-v12/README.md) を見る。設計書とモックが違うときは、設計書に従う。モックの中身・見方・今の扱いは、モックごとの `README.md` に書く。

| モック | 場所 |
| --- | --- |
| NDF の認証 | [account-auth/](account-auth/README.md) |
| ビギナーモード | [beginner-mode/](beginner-mode/README.md) |
| 共有文書 | [documents/](documents/README.md) |
| エディター | [editor/](editor/README.md) |
| フィーチャートグル | [feature-toggles/](feature-toggles/README.md) |
| アクションを減らす | [fewer-actions/](fewer-actions/README.md) |
| Google アカウント連携 | [google-account/](google-account/README.md) |
| 部品の位置関係 | [layout/](layout/README.md) |
| ミッションモード | [mission/](mission/README.md) |
| ndf-home | [ndf-home/](ndf-home/README.md) |
| オンボーディング | [onboarding/](onboarding/README.md) |
| パネルの配置 | [panels/](panels/README.md) |
| PC を休ませる・終了する・切り離す | [pc-stop/](pc-stop/README.md) |
| 進捗のパネル | [progress/](progress/README.md) |
| 作り直す前の画面 | [project/](project/README.md) |
| 会話の見出し | [session-head/](session-head/README.md) |
| セッションの一時停止 | [session-pause/](session-pause/README.md) |
| ターミナルパネル | [terminal/](terminal/README.md) |
| チャットモード | [ui-v12/](ui-v12/README.md) |
| 音声入力 | [voice-input/](voice-input/README.md) |

## 手元で見る

利用者の PC の Chrome で見せるときは、プロジェクト Skill `mock-viewer`（`npm run mock:up`）で、コンテナからモック専用の Chrome の http://ndf-mock.localhost/ に出す（別ウィンドウでページ「画面の基盤（#12）」が開く）。接続先の指定は Skill の手順に従う。Chrome を使えないときは、リポジトリを取得した利用者の PC で次のとおり HTTP のサーバーを起動し、同じ PC のブラウザーで開く。`--bind 127.0.0.1` は外さない。外すと、同じネットワークの第三者にも承認前のモックが配られる。リモートのホストやコンテナでも同じコマンドで起動し、ポート 8000 を転送してから、利用者の PC で同じ URL を開く。転送先は利用者の PC のループバック（`127.0.0.1`・`localhost`）だけにする。エディタのポートの公開（公開ポート）や共有 URL は使わない。使うと、その URL にアクセスできる第三者に承認前のモックが配られる。リモートのホスト上で起動した場合は、そのホストへ SSH で接続して転送する（`ssh -L 127.0.0.1:8000:127.0.0.1:8000 <ホスト>`）。このコマンドの先頭の `127.0.0.1` は省かない。省くと、SSH の設定で `GatewayPorts yes` が有効な場合に、利用者の PC のポート 8000 に接続できる第三者にも承認前のモックが配られる。コンテナの中で起動した場合は、そのコンテナのポート 8000 を利用者の PC のループバックへ転送できるエディタの機能を使う。コンテナの外のホストへ SSH で転送しても、コンテナの中の `127.0.0.1` には届かない。

```bash
python3 -m http.server --bind 127.0.0.1 -d docs/nd-factory/mock 8000
```

http://127.0.0.1:8000/ の後にモックの場所を足して開く（例: http://127.0.0.1:8000/ui-v12/index.html ）。

## 直し方

このディレクトリのファイルを直して Pull Request にする。例・サンプルには作り物の値だけを使う（AGENTS.md）。
