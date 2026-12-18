# 骨組みの古い利用者の表を消す手順

骨組みの古い利用者の表（`<prefix>-<environment>-accounts`。アプリのスタックの構成の ID `UsersTable`）を、反映のパイプラインだけで 2 回に分けて消す（[#1207](https://github.com/devbasex/nd-factory/issues/1207)。[#15](https://github.com/devbasex/nd-factory/issues/15) の残り）。表は関数の環境変数と権限から外してあり、どの関数も読み書きしない。

パイプラインの外の直の操作（コンソール・`aws dynamodb delete-table`）で表を消さない。反映の経路を通らず、反映した状態を照らす記録も残らない（MVV の P1）。

## 順序

| 段 | すること | 表 | 済んだかの見方 |
| --- | --- | --- | --- |
| 0. 戻しの予行 | 下の「戻しの予行」で、時点を指した復元（PITR）から別の名前の表へ戻せることを確かめ、記録を書く | 残る | 下の「予行の記録」が埋まっている |
| 1. 1 回目の反映 | 表の定義の残す設定（`RemovalPolicy.RETAIN`）を消す設定（`RemovalPolicy.DESTROY`）へ変えて反映する。論理 ID・名前・鍵は変えない | 残る | 反映の後、スタックのテンプレートの `UsersTable9725E9C8` の `DeletionPolicy` が `Delete` で、表が `ACTIVE` のまま |
| 2. 2 回目の反映 | 1 回目の反映が済んでから、`infra/lib/app-stack.ts` の表の定義と `infra/lib/naming.ts` の名前（`accountsTable`・`usersApiFunction`）を外して反映する | 消える | `aws dynamodb describe-table --table-name <prefix>-<environment>-accounts …` が `ResourceNotFoundException` を返す |

1 回目と 2 回目を 1 つの反映にまとめない。残す設定のまま定義を外すと、CloudFormation は表を管理から外すだけで消さない。

## 各反映の前に持ち主が差分を見る

反映のパイプラインは、起点のブランチ（`develop`）への push から人の承認を待たずに反映する（[pipeline-approval.md](pipeline-approval.md)）。そのため、各反映の差分は `develop` へのマージの前に、持ち主が Pull Request で見て承認する。

| 反映 | Pull Request で見る差分 | 差分に出てはいけないもの |
| --- | --- | --- |
| 1 回目 | 表 `UsersTable9725E9C8` の `DeletionPolicy` と `UpdateReplacePolicy` が `Retain` から `Delete` へ変わる行だけ | 表の置き換え（論理 ID・名前・鍵の変更）と、ほかの表の設定の変更 |
| 2 回目 | 表 `UsersTable9725E9C8` の削除だけ | ほかの表・関数・権限の削除と変更 |

反映の後は、準備の段が残す `approval/diff.txt`（[反映の後に記録を読む](pipeline-approval.md#反映の後に記録を読む)）が、Pull Request で見た差分と同じかを確かめる。

## 戻しの予行

消す前に、時点を指した復元で表を別の名前の表へ戻せることを確かめる。表を作る・消す操作なので、手順 2 と 5 の前に持ち主の承認を受ける（MVV の P1）。AWS CLI のコマンドは、どれも末尾に `--profile <profile> --region <region>` を付けて打つ（例では「…」と略す）。接続先は [アプリのスタックを消した後に作り直す](setup.md#アプリのスタックを消した後に作り直す) の 0 と同じ方法で確かめる。

1. 戻せる時点の範囲と、今の表の件数を見る

   ```bash
   aws dynamodb describe-continuous-backups --table-name <prefix>-<environment>-accounts … \
     --query "ContinuousBackupsDescription.PointInTimeRecoveryDescription"
   aws dynamodb scan --table-name <prefix>-<environment>-accounts --select COUNT …
   ```

2. 承認を受けて、直近の時点を別の名前の表へ復元する

   ```bash
   aws dynamodb restore-table-to-point-in-time \
     --source-table-name <prefix>-<environment>-accounts \
     --target-table-name <prefix>-<environment>-accounts-restored-<YYYYMMDDhhmmss> \
     --use-latest-restorable-time …
   aws dynamodb wait table-exists --table-name <prefix>-<environment>-accounts-restored-<YYYYMMDDhhmmss> …
   ```

3. 復元した表の鍵と件数を、手順 1 の今の表と照らす。行の値は記録へ出さない

   ```bash
   aws dynamodb describe-table --table-name <prefix>-<environment>-accounts-restored-<YYYYMMDDhhmmss> … \
     --query "Table.[TableStatus,KeySchema]"
   aws dynamodb scan --table-name <prefix>-<environment>-accounts-restored-<YYYYMMDDhhmmss> --select COUNT …
   ```

4. 下の「予行の記録」に、日時・戻した時点・2 つの件数・かかった時間を書く
5. 承認を受けて、復元した表を消す。名前の `-restored-` を見てから打つ。残すと費用が掛かり、消したはずの行が残る

   ```bash
   aws dynamodb delete-table --table-name <prefix>-<environment>-accounts-restored-<YYYYMMDDhhmmss> …
   ```

## 消した後に戻す

2 回目の反映で表が消えた後に戻すときは、表を消すときに DynamoDB が自動で作る控え（PITR を有効にした表を消すと作られ、35 日残る）から、予行と同じく別の名前の表へ戻す。`aws dynamodb list-backups --table-name <prefix>-<environment>-accounts --backup-type SYSTEM …` で控えの ARN を見て、`aws dynamodb restore-table-from-backup --target-table-name <名前> --backup-arn <ARN> …` を打つ。表を作る操作なので、持ち主の承認を受けてから打つ（MVV の P1）。同じ名前の表をスタックの定義へ戻す手順は無い。どの関数も表を読まないので、戻すのは行を取り出すためだけである。

## 予行の記録

予行をした人が書く。行の値と、インフラの実際の値（アカウント ID・ARN・環境の名前）は書かない。

| 項目 | 結果 |
| --- | --- |
| 予行の日時（UTC） | まだ |
| 戻した時点（UTC） | まだ |
| 今の表の件数 | まだ |
| 復元した表の件数 | まだ |
| 復元にかかった時間 | まだ |
| 復元した表を消した日時（UTC） | まだ |
