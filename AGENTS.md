# AGENTS.md

このリポジトリで作業する AI と人の約束である。手順の詳しい中身は `docs/operations/` にある。

## リポジトリの形

| 置き場 | 中身 |
| --- | --- |
| `packages/contracts/` | 形の正本。設定のファイル・API の経路・フロントの設定の値・設置のコマンドの終了コードの形を zod で持ち、JSON Schema と見本と文書の表を作る |
| `packages/core/` | 横断の部品（時計・ID・伏せ字・ログなど）。`packages/contracts/` だけに依存し、`apps/*` が使う。フロントが使うモジュールは `node:` の組み込みを読まない。中身は [詳細設計](docs/nd-factory/detail/core.md) |
| `apps/api/` | API の経路（Lambda） |
| `apps/web/` | フロント（React と TypeScript、Vite で束ねる）と e2e |
| `apps/browser-extension/` | [手元の Chrome](docs/nd-factory/local-browser.md) の拡張機能（Manifest V3、Vite で束ねる）。フロントが zip で配る |
| `infra/` | AWS CDK のスタック（アプリのスタック・反映のパイプライン）と設置のコマンド |
| `tools/` | 参照の検査と CI の定義のテスト |
| `docs/operations/` | 設置・設定のファイル・反映のパイプライン・IdP のクライアントと App の作り方・SaaS オーナーの手順・シークレットを控えから戻す手順 |
| `docs/nd-factory/` | 今の nd-factory を読むための文書の一式。入口は[文書サイト](https://devbasex.github.io/nd-factory/)で、要求定義書・設計書・機能ごとの詳細設計書と、何をどの順で作るかの [実装計画](docs/nd-factory/plan.md)・用語集（`glossary.json` と、新しい語を 1 語 1 ファイルで足す `glossary/terms/`）を持つ。`README.md`・`design.md`・`disk-space.md`・`requirements.md`・`mock/README.md` と、よく変わる詳細設計書（`detail/machines.md` など）と用語集の文書（`glossary.md`・`glossary/*.md`）は、断片から組み立てるまとめの文書で、Git に置かない。`fragments/` の下の断片（用語集はもとのデータ）を直す（手元で読むときは `ndf records docs build` と `ndf records glossary render` を打つ。[まとめの文書と断片](docs/nd-factory/detail/repository.md#まとめの文書と断片)。まとめの文書を足すと CI の `check` が落とす）。まだ作っていない部分の設計も、詳細設計書の「これから作るもの」にある（入口は設計書の「主題ごとの設計」）。ファイルを足したら、受け持つ詳細設計書の `covers:` に当てる（`tools/test/nd-factory-docs.test.ts` が落とす）。テスト（`test/`・`e2e/` の下と `*.test.ts`）・README・文書は `covers:` に書かない（commit の前の検査が止める） |
| `ndf-pin.json` | NDF の固定の値（キー `ndf_ref`）と、それを指す配布のタグ（キー `ndf_tag`）。`ndf_ref` のキーはこのファイルの 1 か所だけに置く。Renovate が最新の配布のタグへ上げるので、手で書き換えない |

## 開発の指針

判断の基準とやってよいことは [プロジェクトの指針](.ndf/policy.md)（`.ndf/policy.md`）にあり、NDF がオーガナイザー・ワーカー・レフェリーに渡す。オーガナイザーが使う手順と書き方の指針は、プロジェクト Skill [`nd-factory-dev-guidelines`](.claude/skills/nd-factory-dev-guidelines/SKILL.md) にある。AI のメモリと引継ぎ文書には指針を書かず、指針か Skill か設計書か `.ndf/` に書く。

## コードの決まり

- 言語・フロントの組み方・TypeScript の書き方・テストの置き方・NDF の版の扱いの細則は、[CI と手元の検査の言語と書き方の決まり](docs/nd-factory/detail/ci.md#言語と書き方の決まり) に従う
- 形を変えるときは `packages/contracts/` を直し、`npm run generate` で生成物を作り直してコミットする。CI の `check` が生成物の古さを落とす。保存する形の番号（`data-form.json` の `writes` と `reads.to`）もこのコマンドが決めるので、`main` と重なっても手で直さない
- `docs/` に足す画像は可逆の WebP にし、同じ画像を 2 か所に置かない（[文書の画像](docs/nd-factory/detail/repository.md#文書の画像)。CI の `check` が落とす）
- CI と開発の道具・イメージ・GitHub Actions・Node.js・NDF の版は、常に最新を使う。固定の値は Renovate（`.github/renovate.json`）が Pull Request で上げ、手で書き換えない。版の固定を足すときは Renovate が読む形にするか、理由を添えて例外に足す（[道具とイメージの版](docs/nd-factory/detail/ci.md#道具とイメージの版)。`tools/test/version-pins.test.ts` が落とす）
- 手元の確かめは `npm run check`（lint・型検査・生成物の差・`docs/` に足した画像・通す・止めるの決まりに反する作り・単体テスト）と `npm run e2e`

## 反映の経路

| 環境 | 経路 |
| --- | --- |
| 運用する環境（検証環境） | アプリのスタックは反映のパイプライン（`main` への push → 準備 → 反映。人の承認の段は持たない）だけで反映する。`main` へのマージはリリースの承認を取らない。本番のリリースは GitHub Release を作ることで、その前にリリース承認ゲートで持ち主の承認を受け、`ndf run --release` だけで作る。タグを手で作らない。本番の環境ができるまで、Release では何も反映されない。手順は [docs/operations/pipeline-approval.md](docs/operations/pipeline-approval.md#リリースの前の確認) にある。反映した版の番号は、準備の段が取る dev の番号（`X.Y.Z-dev.N`）で、取れない反映だけ年月日の番号（`2027.01.05-0903`）になる。リリースのタグは年月日の番号である（[バージョン](docs/nd-factory/detail/repository.md#バージョン)）。番号を人や AI が決めない。パイプラインのスタック自身は設置のコマンドで反映する（`--stack pipeline`） |
| 自分で設置する人 | 設置のコマンドで反映する。`npm run nd-setup -- diff` で差分と確認の値を見てから、`npm run nd-setup -- deploy --confirm <確認の値>` を打つ |

`cdk deploy` を設置のコマンドの外で直に打たない。`deploy` は `diff` が保存した合成の結果だけを反映し、確認の値が違えば止まる。
手順は [docs/operations/setup.md](docs/operations/setup.md) と [docs/operations/pipeline-approval.md](docs/operations/pipeline-approval.md) にある。

## 秘密とインフラの値を置かない

- 秘密の値（client secret・token・鍵）をリポジトリ・合成の出力・CI の記録・課題に置かない。秘密は秘密の器（Secrets Manager）に置き、スタックは動的な参照で読む
- インフラの実際の値（アカウント ID・資源の ID・ARN・端点）・実在の profile の名前・運用する環境の名前をリポジトリに置かない。AWS のアカウントとリージョンは profile から、ほかの環境の値はリポジトリの外の設定のファイルから受ける（[docs/operations/settings.md](docs/operations/settings.md)）
- 例・テスト・見本には作り物の値だけを使う（アカウント `123456789012`・リージョン `us-west-2`・接頭辞 `acme`・メール `ops@example.com`）
- S3 の置き場の名前と端点の例には `acme` を使わず（実在の名前になり得る）、`amzn-s3-demo-bucket` の形か置き換え記号（`<名前>`・`${名前}`）を使う。ARN の例は、資源の欄を置き換え記号にするか、`.gitleaks.toml` の一覧にあるものを使う。理由と許す形は [漏れの検査](docs/nd-factory/detail/leak-check.md) にある
- CI は AWS の資格情報を持たない。ワークフローに資格情報を足さない（`tools/test/ci-definition.test.ts` が落とす）。例外は、GitHub Pages へ公開するジョブの `id-token: write` だけである
- 照合の語（参照の検査が探す旧い側の名前）はリポジトリに書かない。CI の秘密 `REF_CHECK_TERMS` から受ける
- 実際の値（アカウント・profile・環境の名前）を探す正規表現はリポジトリに書かない。環境 `leak-scan` の秘密 `LEAK_CHECK_PATTERN` から受け、main への push ごとと、main の定期・手動の全体の `ci` で `leak-check-push` が `.gitleaks.toml` に重ねて探す（[docs/operations/ci-checks.md](docs/operations/ci-checks.md)）。公開の記録に出すのは当たりの件数だけで、値と場所は出さない。`leak-check-push` が成功していないコミットはリリースしない（`ndf run --release` がこの検査の終わりを待ち、成功するまで承認を求めない。`.ndf/project.json` の `release.ci.checks`）。gitleaks の当たりは値の行の `gitleaks:allow` と `.gitleaksignore` では外せない。正当な当たりは当てた規則の `[[rules.allowlists]]`（`.gitleaks.toml` か `tools/checks/gitleaks-default.toml`）に理由を添えて足す。（[docs/operations/ci-checks.md](docs/operations/ci-checks.md) の「正当な当たりを規則単位で外す」）
