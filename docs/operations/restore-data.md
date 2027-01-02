# データを戻す手順

壊れたか、誤って消したデータを、控えから戻す。対象は、サービスのテーブル（DynamoDB）と S3 の置き場である。どれをどれだけ残すかは [保持の期間と消す書き手](../nd-factory/detail/data-retention.md#保持の期間と消す書き手) にある。

| 戻すもの | 控え | 戻せる範囲 | 手順 |
| --- | --- | --- | --- |
| テーブル `db-secrets` | DynamoDB の時点を指した復元（PITR） | 直近 35 日 | [シークレットを控えから戻す手順](restore-secrets.md)（専用のコマンドがある） |
| ほかのサービスのテーブル（`db-*`）とエディターのチケットの表 | 同じ | 直近 35 日 | [サービスのテーブルを戻す](#サービスのテーブルを戻す) |
| S3 の置き場 | 持たない（版を持たない） | — | [S3 の置き場は控えを持たない](#s3-の置き場は控えを持たない) |

## 共通の前提

| 要るもの | 中身 |
| --- | --- |
| AWS の profile | 戻す設置のアカウントへ入れる profile。コマンドには `--profile <profile> --region <region>` を必ず付ける（例では「…」と略す）。省くと、同じ名前の別の環境の資源へ書きうる。初めに `aws sts get-caller-identity --profile <profile> --region <region> --query Account` で、アカウントを確認する |
| 承認 | どの手順も、反映のパイプラインと設置のコマンドの外で AWS の資源を作る・変える・消す（[MVV の P1](../../.ndf/mvv.md#必ず人の承認が要る操作)）。資源を作る段・今のデータへ書く段・資源を消す段の前に、それぞれ設置の持ち主の承認を受ける |
| 記録 | この手順の書き込みは、nd-factory の操作の記録に載らない。戻した日時・時点・対象・打った人を、運用の記録に残す |

戻す時点は、壊れ始める直前の、秒までの UTC の日時にする（例 `2026-01-02T03:04:05Z`）。時点より後の正しい変更も戻るので、遠い時点を選ばない。

## サービスのテーブルを戻す

今のテーブルは入れ替えない。別の名前のテーブルへ復元し、失った行か壊れた行だけを今のテーブルへ写す。入れ替えると、その後の正しい変更まで古くなる。テーブルの名前はスタックが決めるので、同じ名前で作り直すと、ストリーム・TTL・PITR・索引の設定がスタックと食い違う。

1. 選べる時点の範囲を見る

   ```bash
   aws dynamodb describe-continuous-backups --table-name <prefix>-<environment>-db-<名前> \
     --query "ContinuousBackupsDescription.PointInTimeRecoveryDescription" …
   ```

2. 承認を受けて、別の名前のテーブルへ復元する。テーブル `db-local` は専用の KMS の鍵で暗号化しているので、同じ鍵を指す。鍵は `aws dynamodb describe-table --table-name <prefix>-<environment>-db-local --query Table.SSEDescription.KMSMasterKeyArn …` で読む。ほかのテーブルでは `--sse-specification-override` を付けない

   ```bash
   aws dynamodb restore-table-to-point-in-time \
     --source-table-name <prefix>-<environment>-db-<名前> \
     --target-table-name <prefix>-<environment>-db-<名前>-restored-<時点の数字だけ> \
     --restore-date-time <時点> \
     [--sse-specification-override Enabled=true,SSEType=KMS,KMSMasterKeyId=<鍵の ARN>] …
   aws dynamodb wait table-exists --table-name <prefix>-<environment>-db-<名前>-restored-<時点の数字だけ> …
   ```

3. 戻す行を決める。区切り（`pk`）ごとに、復元したテーブルと今のテーブルを読んで比べる（`aws dynamodb query --key-condition-expression "pk = :pk" --consistent-read …`）。同じ区切りの行は 1 つの集約として一緒に書かれたものなので、戻すときも区切りを単位に決める。表 `audit` の行は追記だけなので、今に無い行だけが戻す候補になる
4. 戻す一覧（テーブル・`pk`・`sk`・今の行の有無と `version`）を見せて承認を受け、1 行ずつ写す。今に無い行は、無いことを条件に書く。今の行を古い行で上書きするときは、読んだときの `version` のままであることを条件に書く

   ```bash
   # 今に無い行
   aws dynamodb put-item --table-name <prefix>-<environment>-db-<名前> --item file://<行>.json \
     --condition-expression "attribute_not_exists(pk)" …
   # 今の行を上書きする
   aws dynamodb put-item --table-name <prefix>-<environment>-db-<名前> --item file://<行>.json \
     --condition-expression "version = :v" --expression-attribute-values '{":v":{"N":"<読んだ version>"}}' …
   ```

   条件が外れたら、その行は読んだ後に変わっている。上書きせず、3 から読み直す。行の JSON は復元したテーブルの `get-item` の `Item` をそのまま使い、手で書き換えない。リポジトリの中には置かない
5. 戻ったことを見る。区切りをもう一度読み、復元したテーブルと同じになったことと、フロントで当たる人がその中身を読めることを確認する
6. 承認を受けて、復元したテーブルを消す。残すと、消したはずの行が期限なく残り、要求の数の費用もかかる。名前の `-restored-` を見てから打つ

   ```bash
   aws dynamodb delete-table --table-name <prefix>-<environment>-db-<名前>-restored-<時点の数字だけ> …
   ```

戻さないもの:

- 表 `idempotency` の行は戻さない。24 時間で消える冪等キーで、戻すと、後から送り直した要求が前の結果を受け取る
- TTL の期限を過ぎた行は、写しても TTL がまた消す。消えたことが壊れた原因でなければ戻さない
- 永久にアーカイブしたプロジェクトと、退会した利用者・消したチームの行は戻さない。定期ジョブが消したものは、消すと決めたものである

## S3 の置き場は控えを持たない

どの置き場も、サービスの状態を持たない。そのため版（バージョニング）を持たせず、失ったら反映で作り直す。版を持たせると、消した中身の古い版が残り、保存の費用がかかり続ける（[MVV の Value 6](../../.ndf/mvv.md#value)）。

| 置き場 | 中身 | 失ったとき |
| --- | --- | --- |
| フロントの置き場 | フロントのビルドの成果物・`config.json`・nd ランタイムの配布物 | アプリのスタックを反映し直す（運用する環境は反映のパイプラインを動かし直し、自分で設置する人は `diff` と `deploy`）。前の版のチャンクは戻らないので、開いたままのフロントは読み直しになる |
| 画像の一時置き場 | 会話の文に添えた画像。1 日（一時停止の間に待たせる文の画像は 30 日）で消える | 戻さない。届く前に失った画像は、利用者が添え直す |
| 再開用のコピーの置き場 | 停止したセッションを別の PC で続けるための、暗号化したコピー。72 時間で消える。フィーチャートグル `session_move` が Off の間は空である | 戻さない。作業のもとは元の PC に残る |
| プラグインの検索の元の写しの置き場 | Anthropic の公式の一覧と MCP Registry の写し | 戻さない。次の検索が取得し直す。MCP Registry は全部の取得に数分かかり、終わるまでの検索は 503 `catalog_unavailable` で断る |
| 反映のパイプラインの成果物の置き場 | パイプラインの段の間で渡す成果物。7 日で消える | 戻さない。パイプラインを動かし直す |

状態を持つ置き場を足すときは、版と保持の期間を、その設計で決めてから足す。
