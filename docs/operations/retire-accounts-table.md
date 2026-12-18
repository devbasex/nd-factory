# 骨組みの古い利用者の表を消す手順

骨組みの古い利用者の表（`<prefix>-<environment>-accounts`。アプリのスタックの構成の ID `UsersTable`）を、反映のパイプラインだけで 2 回に分けて消す（[#1207](https://github.com/devbasex/nd-factory/issues/1207)。[#15](https://github.com/devbasex/nd-factory/issues/15) の残り）。表は関数の環境変数と権限から外してあり、どの関数も読み書きしない。

パイプラインの外の直の操作（コンソール・`aws dynamodb delete-table`）で表を消さない。反映の経路を通らず、反映した状態を照らす記録も残らない（MVV の P1）。

## 順序

| 段 | すること | 表 | 済んだかの見方 |
| --- | --- | --- | --- |
| 1. 1 回目の反映 | 表の定義の残す設定（`RemovalPolicy.RETAIN`）を消す設定（`RemovalPolicy.DESTROY`）へ変えて反映する。論理 ID・名前・鍵は変えない。#1207 で変えた | 残る | 反映の後、スタックのテンプレートの `UsersTable9725E9C8` の `DeletionPolicy` が `Delete` で、表が `ACTIVE` のまま |
| 2. 2 回目の反映 | 1 回目の反映が済んでから、`infra/lib/app-stack.ts` の表の定義と `infra/lib/naming.ts` の名前（`accountsTable`・`usersApiFunction`）を外して反映する。[#1244](https://github.com/devbasex/nd-factory/issues/1244) で外した | 消える | `aws dynamodb describe-table --table-name <prefix>-<environment>-accounts …` が `ResourceNotFoundException` を返す |

1 回目と 2 回目を 1 つの反映にまとめない。CloudFormation は、消す資源に前に反映したテンプレートの `DeletionPolicy` を使う。残す設定のまま定義を外すと、表を管理から外すだけで消さない。表は残るので行は失われないが、名前が残り、後から直の操作で消すことになる。本番（`main`）へも、版上げで 1 回目を反映してから 2 回目を入れる。2 回目が `develop` にある間に版上げをするときは、1 回目だけを含む版を先に出して反映を見届け、2 回目を次の版で出す。

戻しの予行は行わない。どの関数も表を読み書きしなかった（2 回目の前の `git grep accountsTable` の当たりは表の定義と名前だけ）ので、消しても失う使い道が無い。表は時点を指した復元（PITR）を持つので、要るときは下の「戻す手順」で戻す。

## 各反映の前に持ち主が差分を見る

反映のパイプラインは、起点のブランチ（`develop`）への push から人の承認を待たずに反映する（[pipeline-approval.md](pipeline-approval.md)）。そのため、各反映の差分は `develop` へのマージの前に、持ち主が Pull Request で見て承認する。

| 反映 | Pull Request で見る差分 | 差分に出てはいけないもの |
| --- | --- | --- |
| 1 回目 | 表 `UsersTable9725E9C8` の `DeletionPolicy` と `UpdateReplacePolicy` が `Retain` から `Delete` へ変わる行だけ | 表の置き換え（論理 ID・名前・鍵の変更）と、ほかの表の設定の変更 |
| 2 回目 | 表 `UsersTable9725E9C8` の削除だけ | ほかの表・関数・権限の削除と変更 |

反映の後は、準備の段が残す `approval/diff.txt`（[反映の後に記録を読む](pipeline-approval.md#反映の後に記録を読む)）が、Pull Request で見た差分と同じかを確かめる。

## 戻す手順

表は残っても消えても、別の名前の表へ戻して行を取り出す。同じ名前の表をスタックの定義へ戻す手順は無い。どの関数も表を読まないので、戻すのは行を取り出すためだけである。表を作る・消す操作なので、手順 2 と 4 の前に持ち主の承認を受ける（MVV の P1）。AWS CLI のコマンドは、どれも末尾に `--profile <profile> --region <region>` を付けて打つ（例では「…」と略す）。接続先は [アプリのスタックを消した後に作り直す](setup.md#アプリのスタックを消した後に作り直す) の 0 と同じ方法で確かめる。

1. 戻す元を見る

   - 表が残っているとき（2 回目の反映の前）: 時点を指して戻せる範囲を見る

     ```bash
     aws dynamodb describe-continuous-backups --table-name <prefix>-<environment>-accounts … \
       --query "ContinuousBackupsDescription.PointInTimeRecoveryDescription"
     ```

   - 表が消えた後（2 回目の反映の後）: 表を消すときに DynamoDB が自動で作る控え（PITR を有効にした表を消すと作られ、35 日残る）の ARN を見る

     ```bash
     aws dynamodb list-backups --table-name <prefix>-<environment>-accounts --backup-type SYSTEM …
     ```

2. 承認を受けて、別の名前の表へ戻す

   ```bash
   # 表が残っているとき。戻す時点は --restore-date-time <UTC の日時> で指す（直近なら --use-latest-restorable-time）
   aws dynamodb restore-table-to-point-in-time \
     --source-table-name <prefix>-<environment>-accounts \
     --target-table-name <prefix>-<environment>-accounts-restored-<YYYYMMDDhhmmss> \
     --restore-date-time <UTC の日時> …
   # 表が消えた後
   aws dynamodb restore-table-from-backup \
     --target-table-name <prefix>-<environment>-accounts-restored-<YYYYMMDDhhmmss> \
     --backup-arn <手順 1 の ARN> …
   aws dynamodb wait table-exists --table-name <prefix>-<environment>-accounts-restored-<YYYYMMDDhhmmss> …
   ```

3. 戻した表の状態・鍵・件数を見る。行の値は記録へ出さない

   ```bash
   aws dynamodb describe-table --table-name <prefix>-<environment>-accounts-restored-<YYYYMMDDhhmmss> … \
     --query "Table.[TableStatus,KeySchema]"
   aws dynamodb scan --table-name <prefix>-<environment>-accounts-restored-<YYYYMMDDhhmmss> --select COUNT …
   ```

4. 行を取り出したら、承認を受けて戻した表を消す。名前の `-restored-` を見てから打つ。残すと費用が掛かり、消したはずの行が残る

   ```bash
   aws dynamodb delete-table --table-name <prefix>-<environment>-accounts-restored-<YYYYMMDDhhmmss> …
   ```
