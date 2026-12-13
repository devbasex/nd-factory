---
covers:
  - ".github/workflows/ci.yml"
  - ".github/workflows/ndf-contract.yml"
  - ".github/zizmor.yml"
  - ".dependency-cruiser.cjs"
  - ".node-version"
  - "eslint.config.js"
  - "knip.jsonc"
  - "ndf-pin.json"
  - "package.json"
  - "tsconfig.base.json"
  - "vitest.config.ts"
  - "vitest.integration.config.ts"
  - "tools/package.json"
  - "tools/tsconfig.json"
  - "tools/checks/src/ndf-contract-check.ts"
  - "tools/checks/src/ndf-contract-fetch.ts"
  - "tools/checks/src/ndf-contract-sync.ts"
  - "tools/ref-check/**"
---
# CI と手元の検査

このリポジトリの変更が、決まりを守っているかを機械で確かめる。多くのコードを AI が並列に書くので、レビューで人が毎回見なくてよいことを、検査に移している。

## モジュールの構成

| 検査 | 場所 | 見つけるもの |
| --- | --- | --- |
| `check` | `eslint.config.js`・`tsconfig.base.json`・`vitest.config.ts` ほか | 書き方・型・古い生成物・テスト・依存の向き・使っていないコード・この文書の一式とファイルのずれ |
| `synth` | `.github/workflows/ci.yml` | 資格情報なしで合成できること |
| `e2e` | 同上 | 画面の操作。3 つに分けて動かし、まとめのジョブが判定する |
| `ref-check` | `tools/ref-check/` | 公開してはいけない、別の仕組みの名前 |
| `workflow-audit` | `.github/zizmor.yml` | ワークフローの危ない書き方 |
| `ndf-contract` | `tools/checks/src/ndf-contract-*.ts`・`ndf-pin.json` | NDF の契約との食い違い |

もう 1 つの必須の検査 `leak-check` は [漏れの検査](leak-check.md) が受け持つ。

手元では `npm run check` が、書き方・型・生成物・単体テストを確かめる。検査のコマンドは `package.json` にある。

## 流れ

Pull Request を出すと、必須の検査が並列に動く。全部が通るまでマージできない。`e2e` は、分けたジョブの結果と、動いたテストの組を突き合わせてから通す。分けたどれかが動かなかったときに、通ったことにしないためである。

NDF の契約は、Pull Request ごとと定期の両方で照合する。NDF の側が変わったときは、こちらに変更が無くても壊れるためである。

## 異常系

| 起きたこと | 扱い |
| --- | --- |
| 分けた e2e の 1 つが取り消された・飛ばされた | まとめのジョブが失敗にする。GitHub は、飛ばしたジョブを成功と数える |
| 照合の語の秘密が空 | 失敗にする。何も探さずに通ったことに気づけない |
| NDF の契約のサンプルを取れない | 失敗にし、契約の食い違いと別の終わり方で示す |
| 新しい置き場を足した | 依存の検査と詳細設計書の照合が、決まりの無い場所として示す |
| ファイルの受け持ちが無い・重なる、`covers` や一式の中のリンクの先が無い | 単体テストが落ち、当たったパスを並べる。受け持ちの決まりは [文書の入口](../README.md#機能の一覧) にある |

## 決めたことと理由

- **CI に AWS の資格情報を渡さない**。公開のリポジトリで、だれでも Pull Request を出せる。渡さなければ、ワークフローを書き換えられても AWS へ届かない。足すと、CI の定義のテストが落ちる
- **外の Action をコミットの値で固定する**。タグは後から別の中身に付け替えられる
- **依存の向きを検査にする**。[設計書の依存の向き](../design.md#依存の向き) は、1 回の便利な import で崩れる。崩れた後に直すより、入る前に止めるほうが安い
- **使っていないコードを落とす**。AI は、前の案の関数を残しやすい。残ったものを次の AI が手本にする
- **文書とコードの対応を検査にする**。受け持つ文書の無いファイルは、変えても直す文書が決まらず、文書が古くなる。2 本が受け持つと、同じことを 2 か所に書く。対応は機械で決まるので、単体テストで落とす。書いた中身が合っているかは検査できず、レビューで見る
- **型の検査を厳しくする**。実行してから分かる誤りを、書いた時点で見つける
- **単体と結合のテストを分ける**。外の道具を起動する遅いテストを混ぜると、手元で流さなくなる
- **必須の検査がそろうまでを 5 分に保つ**。待ちが長いと、次の作業を始めてしまい、直しに戻る手間が増える
- **使う NDF の版を 1 か所に固定する**。版が 2 か所にあると、照合した版と動かす版がずれる
- **`@types/node` の版を、動かす Node.js の版に合わせる**。型だけが新しいと、無い機能を使うコードが通る

細かい仕様は [CI の検査の並列](../../specifications/ci-parallel-checks.md) と [NDF の契約の使い方](../../specifications/ndf-contract-use.md)、必須の検査の設定は [運用の手順](../../operations/ci-checks.md) にある。
