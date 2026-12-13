---
covers:
  - "infra/package.json"
  - "infra/tsconfig.json"
  - "infra/cdk.json"
  - "infra/bin/app.ts"
  - "infra/lib/api-routes.ts"
  - "infra/lib/app-stack.ts"
  - "infra/lib/cost-watch.ts"
  - "infra/lib/naming.ts"
  - "infra/lib/network.ts"
  - "infra/lib/tasks.ts"
  - "infra/lib/web-rewrite.ts"
---
# AWS のスタック

nd-factory が動く AWS の資源を、CDK の 1 つのスタックで作る。画面の配信・API・ログイン・テーブル・ネットワーク・費用の見張りである。テーブルと進行テーブルの DB の中身は [データベース](database.md)、反映の経路は [反映のパイプライン](pipeline.md) と [設置のコマンド](setup.md) が受け持つ。

## モジュールの構成

| まとまり | 場所 | 責務 |
| --- | --- | --- |
| 入口 | `bin/app.ts` | 設定のファイルを読み、スタックを組む |
| 本体 | `lib/app-stack.ts` | 配信・ログイン・API の関数・テーブルをつなぐ |
| API の経路 | `lib/api-routes.ts` | contracts の経路の一覧から、経路と起動の許可を作る |
| 画面の URL | `lib/web-rewrite.ts` | 画面のルートを直に開いたときに `index.html` を返す |
| ネットワークと計算 | `lib/network.ts`・`lib/tasks.ts` | 公開のサブネットと、ホステッドのレーンを置く ECS のクラスタ |
| 費用の見張り | `lib/cost-watch.ts` | 月の予算と、知らせの送信先 |
| 名前 | `lib/naming.ts` | 接頭辞と環境から、資源の名前を決める |

## 構成

```mermaid
flowchart LR
  U[利用者の端末] --> CF[CloudFront] --> S3[("S3<br/>画面・配布物")]
  U --> COG[Cognito]
  U --> API["API Gateway<br/>HTTP"] --> L["Lambda<br/>VPC の外"]
  M[手元のマシン] --> API
  M <--> WS["API Gateway<br/>WebSocket"] --> L
  L --> D[("DynamoDB")]
  COG -.-> GH["GitHub の仲介の Lambda<br/>設定があるときだけ"]
  V["VPC<br/>公開のサブネットだけ"] --- A[("Aurora<br/>使わない間は停止")]
  V --- E["ECS のクラスタ<br/>中身はこれから"]
  B["予算"] --> SNS["運用の知らせ"]
```

## 異常系

| 起きたこと | 扱い |
| --- | --- |
| 設定のファイルの形が違う | 合成の前に、足りないものを 1 件ずつ示して止まる |
| 画面のルートを直に開いた | 保存先に無いので、`index.html` に書き換えて返す。`.` を含む名前は書き換えない。無いファイルを画面で返すと、誤りに気づけない |
| ほかの Web サイトが API を呼んだ | 画面のオリジンだけを許すので、ブラウザーが止める |
| 月の費用が予算を超えそう | 運用の知らせへ送る。資源は止めない |
| スタックを消した | 画面の置き場・テーブル・DB は残す |

## 決めたことと理由

- **1 つのスタックにする**。反映する人が、1 つの差分と確認の値で全体を読める。分けると、順と食い違いの確認が増える
- **NAT と常駐する計算を置かない**。使わない間も時間で費用がかかる。レーンは公開のサブネットから外へ出て、外からの通信は受けない
- **API の関数を VPC に入れない**。入れると、外へ出るための NAT が要る
- **合成に AWS の資格情報を使わない**。CI でも設置する人の手元でも、同じ結果が作れる。アカウントごとの値もリポジトリに残らない
- **経路を contracts の一覧から作る**。経路を足し忘れると、実装した操作が 404 になる。関数を起動する許可は API 全体で 1 つにまとめる。経路ごとに作ると、許可の文の大きさの上限を超える
- **関数ごとに権限を分ける**。会話の本文のテーブルを読める関数と、ログインの署名の鍵を使える関数を限る。1 つが破られても、ほかへ届かない
- **VPC の範囲を、よく使われる範囲から外す**。後で手元のネットワークとつなぐ人の番号と重ならない
- **予算は 5 人のチームの見込みに余裕を足した額にする**。見込みは [費用](../../design/platform.md#費用) にある

細かい仕様は [アプリのスタック](../../specifications/app-stack-infrastructure.md) と [画面の URL の書き換え](../../specifications/web-route-rewrite.md) にある。

## これから作るもの

- ホステッドのレーンのタスク定義・イメージの置き場・状態用の S3 バケット。クラスタと権限の器だけがある
- 通知を送る関数
- 本番の環境
