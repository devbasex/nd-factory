---
covers:
  - ".github/workflows/postgres-image.yml"
  - "tools/checks/save-postgres-image.sh"
---
# テストの PostgreSQL のイメージ

[CI](ci.md) の `check-test` が使う PostgreSQL のイメージを、共有の IP アドレスにかかる匿名の取得の上限に左右されずに用意する。

## 流れ

`check-test` は、PostgreSQL のイメージを GitHub Actions のキャッシュに置いた写しから読む。写しがあれば、配布元の `public.ecr.aws` へ取りに行かない。

```mermaid
flowchart LR
  K{"キャッシュに写しがあるか"} -->|ある| L["写しを読み込む（docker load）"]
  K -->|無い| P["配布元から取る（save-postgres-image.sh）"] --> W["写しを置く"] --> L
  L --> U["PostgreSQL を 2 つ起こす"]
  M["main への push（postgres-image）"] -->|写しが無ければ取って置く| K
```

- イメージの名前と要約値は `tools/checks/save-postgres-image.sh` の 1 か所に置く。キャッシュの鍵はこのファイルの要約値なので、版か要約値を変えると写しも作り直す
- Pull Request が読めるキャッシュは、自分のものと `main` のものだけである。`main` の写しは、`postgres-image` のワークフローが `main` への push ごとに有無を見て、無ければ置く。fork からの Pull Request も `main` の写しを読める。秘密も書き込みの権限も要らない
- 配布元へ取りに行くのは、版か要約値を変えた後と、写しが消えた後に、`main` か自分の写しがまだ無い回だけである。取得は 3 回まで試し、だめなら `check-test` がテストの前に落ちる
- 配布元へ行ったかは実行の記録で分かる。行かなかった回は「写しが無いので、PostgreSQL のイメージを配布元から取る」の手順が飛ばされている

## 異常系

| 起きたこと | 扱い |
| --- | --- |
| 写しが無く、配布元にも 3 回断られた | `check-test` は、テストを始める前に失敗する。流し直すと、並んだほかのジョブか `main` への push が写しを置いていればそれを読み、無ければ取り直す |
| 写しを置けない（同じ鍵の写しを別のジョブが先に置いた・キャッシュが応じない） | 警告だけを出し、取ったイメージでテストを続ける |

## 決めたことと理由

- **`check-test` が使う PostgreSQL のイメージは、GitHub Actions のキャッシュの写しから読み、写しが無いときだけ `public.ecr.aws` から取る**。GitHub のランナーは IP アドレスを多くの利用者と共有するので、匿名の取得は、Docker Hub でも `public.ecr.aws` でも上限で断られることがある。断られると、変更に問題が無くても `check` が落ちる。配布元を替えるだけでは、また起きる。写しが無いときの取得元を `public.ecr.aws` にするのは、Docker Hub と同じ要約値のイメージを配り、`check-test` に認証情報を渡さずに済むからである。ワークフローがイメージを直に取るか、写しの有無を見ずに取ると、CI の定義のテストが落ちる
  - サービスコンテナ（`services`）は使わず、手順の中で起こす。サービスコンテナのイメージは、手順より前に配布元から取られるので、写しを読む機会が無い。起こすときは `--pull=never` を付け、写しを読み込めなかったときに Docker Hub へ取りに行かせない
  - 写しは約 170 MB で、リポジトリのキャッシュの上限（10 GB）を npm のキャッシュと分け合う。上限を超えると、最後に使ってから長いものから消える。7 日使われないものも消える。`main` の写しは `check-test` のたびに読むので残りやすく、消えても次の `main` への push で置き直る
  - 採らなかった案: GitHub Container Registry に写しを置く。ワークフローにパッケージの書き込みの権限が要り、Renovate が要約値を上げる Pull Request は、写しを先に置かないと検査が通らない
  - 採らなかった案: ランナーに入っている PostgreSQL を使う。`ubuntu-26.04` に入っているのは 18 で、本番の Aurora の 16 と違う
