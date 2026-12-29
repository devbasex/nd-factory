# 使っていないテーブルを消す手順

どの処理も使わなくなったテーブル `sprints` と `events`（名前は `<prefix>-<environment>-db-sprints` と `<prefix>-<environment>-db-events`）を、反映のパイプラインだけで 2 回に分けて消す（[設計](../../issues/3332/design.md#使っていないテーブルの消し方)）。今は 1 回目（[#3348](https://github.com/devbasex/nd-factory/issues/3348)）で、テーブルは消えない。

`usage` は、行の形（`packages/contracts/src/rows/usage.ts`）だけを決めたもので、スタックに実物のテーブルは無い。1 回目で環境変数を外し、2 回目で行の形を外す。

パイプラインの外の直の操作（コンソール・`aws dynamodb delete-table`）でテーブルを消さない。反映の経路を通らず、反映した状態を照らす記録も残らない（MVV の P1）。

## 順序

| 段 | すること | テーブル | 済んだかの見方 |
| --- | --- | --- | --- |
| 1 回目の反映 | 関数の権限と環境変数から外し、残す設定（`RETAIN`）を消す設定（`DESTROY`）へ変える。論理 ID・名前・キーは変えない | 残る | スタックのテンプレートで、下の 2 つの論理 ID の `DeletionPolicy` が `Delete`。2 つとも `ACTIVE` のまま |
| 2 回目の反映 | 持ち主の承認を受けてから、定義と行の形を外す | 消える | `aws dynamodb describe-table` が、どちらにも `ResourceNotFoundException` を返す |

| テーブル | 論理 ID |
| --- | --- |
| `sprints` | `DbSprintsTable2AECE7A8` |
| `events` | `DbEventsTable40077CAC` |

2 回を 1 つの反映にまとめない。CloudFormation は、前に反映したテンプレートの `DeletionPolicy` で消すかを決める。残す設定のまま定義を外すと、テーブルは管理から外れるだけで AWS に残る。本番へも、1 回目だけを含む Release を先に反映してから、2 回目を次の Release で出す。

1 回目の後は、スタックを消すか、2 つの定義の論理 ID・名前・キーを変えても、テーブルが消える。2 回目までは定義に触れない。

## 各反映の差分で見ること

| 反映 | 出てよい差分 | 出てはいけない差分 |
| --- | --- | --- |
| 1 回目 | 2 つのテーブルの `DeletionPolicy` と `UpdateReplacePolicy` が `Retain` から `Delete` へ変わる。関数の権限と環境変数から、2 つのテーブルと `USAGE_TABLE` が消える | テーブルの置き換えと、ほかのテーブルの設定の変更 |
| 2 回目 | 2 つのテーブルの削除 | ほかのテーブルの削除と変更 |

反映の後は、準備の段が残す `approval/diff.txt`（[反映の後に記録を読む](pipeline-approval.md#反映の後に記録を読む)）で同じことを確かめる。

## 2 回目の反映の手順

AWS CLI のコマンドは、どれも末尾に `--profile <profile> --region <region>` を付けて打つ（例では「…」と略す）。

1. 1 回目が反映済みかを見る。2 つとも `Delete` と出ればよい

   ```bash
   aws cloudformation get-template --stack-name <アプリのスタックの名前> … \
     --query "TemplateBody.Resources.[DbSprintsTable2AECE7A8.DeletionPolicy,DbEventsTable40077CAC.DeletionPolicy]"
   ```

2. 行の数を数える。行の値は記録へ出さない。数え上げの関数（`row-census`）は権限を外したので使えない

   ```bash
   aws dynamodb scan --table-name <prefix>-<environment>-db-sprints --select COUNT …
   aws dynamodb scan --table-name <prefix>-<environment>-db-events --select COUNT …
   ```

3. 行の数と、最後の中身が要らない理由（同じ進みは GitHub の Issue と Pull Request に残る）を持ち主に見せ、承認を受ける
4. 次のものを外す Pull Request を作る
   - `infra/lib/app-stack.ts` の `DbSprints` と `DbEvents`
   - `packages/contracts/src/tables.ts` の 3 つの用途と仕様、`packages/core/src/db.ts` の 3 つの用途
   - `packages/contracts/src/rows/` の `sprints.ts`・`events.ts`・`usage.ts` のうち、ほかから使っていない形
   - `infra/test/support.ts` の `RETIRING_IDS`（2 つのテーブルを、残す設定の検査から除いている）
5. テーブルを消す反映は、CI の `synth` と反映の直前の検査が止める。3 の承認を書いて通す（[データベースやファイルの置き場を、消すか作り直す反映](pipeline-approval.md#データベースやファイルの置き場を消すか作り直す反映)）。種類は `AWS::DynamoDB::GlobalTable`、名前は上の表の論理 ID である

## 戻す手順

| いつ | 戻し方 |
| --- | --- |
| 1 回目の反映の後 | 1 回目の Pull Request を打ち消す Pull Request を反映する。権限・環境変数・残す設定が元に戻る。テーブルと行は変わっていないので、データの操作は要らない |
| 2 回目の反映の後、35 日まで | DynamoDB がテーブルを消すときに自動で作った控えから、別の名前のテーブルへ戻して行を取り出す |
| 2 回目の反映の後、35 日を過ぎてから | 戻せない |

控えから戻す操作は、テーブルを作る・消すので、始める前に持ち主の承認を受ける（MVV の P1）。コマンドは [骨組みの古い利用者の表を消す手順の「戻す手順」](retire-accounts-table.md#戻す手順) と同じで、テーブルの名前の `<prefix>-<environment>-accounts` を `<prefix>-<environment>-db-sprints` か `<prefix>-<environment>-db-events` に読み替える。
