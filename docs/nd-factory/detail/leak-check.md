---
covers:
  - ".gitleaks.toml"
  - ".githooks/pre-commit"
  - ".github/workflows/leak-check-secret.yml"
  - "tools/checks/*.sh"
  - "tools/checks/gitleaks-default.toml"
  - "tools/checks/leak_scan/**"
  - "tools/checks/src/hooks-path.ts"
---
# 漏れの検査

秘密の値と、インフラの実際の値が、公開のリポジトリに入るのを止める。探す道具は gitleaks で、どの規則で・いつ・どこまで探すかをここで決める。

## モジュールの構成

| まとまり | 場所 | 責務 |
| --- | --- | --- |
| 規則 | `.gitleaks.toml`・`tools/checks/gitleaks-default.toml` | 秘密の形と、アカウントの番号・ARN・端点などの形 |
| 1 回の探し | `tools/checks/leak_scan/`・`leak-scan.sh` | 今の木と履歴を探し、読めなかったものを探し直す |
| 秘密の規則での探し | `leak-scan-secret.sh`・`.github/workflows/leak-check-secret.yml` | 実際の値の規則を足して探す |
| 手元 | `.githooks/pre-commit`・`staged-leak-scan.sh`・`src/hooks-path.ts` | commit しようとする中身だけを探す |
| 道具 | `install-gitleaks.sh`・`export-tree.sh` | 版と要約値を固定して入れる・木を取り出す |

## いつ、どの規則で探すか

| いつ | 規則 | 結果が見える人 |
| --- | --- | --- |
| commit の前（手元） | 公開してよい規則 | 本人 |
| Pull Request | 公開してよい規則 | だれでも。必須の検査 |
| マージの直前 | 実際の値の規則も足す。非公開のリポジトリで動く | 限られた人 |
| `main` と `develop` への push | 実際の値の規則も足す。公開の場所で動く | だれでも。実際の値の当たりは件数だけ |

形で分からない値（運用する環境の名前など）は、実際の値そのものを規則にするしかない。その規則を公開のリポジトリに書くと、規則が漏れになる。だから規則は秘密として受け、Pull Request の作者の手が届かない所で使う。

## 異常系

| 起きたこと | 扱い |
| --- | --- |
| 大きい・バイナリ・圧縮のファイルを gitleaks が飛ばした | 展開するか文字として取り出し、探し直す。探せなければ失敗にする |
| 履歴を最後まで読めていない | 失敗にする。途中までの「当たりなし」を通さない |
| 秘密の規則が空 | 失敗にする。規則なしで通ったことに気づけない |
| gitleaks が落ちた・時間が切れた | 失敗にする。見つからなかったのと区別する |
| 手元に gitleaks が無い | commit を止め、入れ方を示す。探さずに通すと、検査があると思い込む |
| 前から使っている pre-commit がある | 先に動かしてから、この検査を動かす。片方でも落ちれば commit を止める |

## 決めたことと理由

- **履歴も探す**。次の commit で消しても、公開の履歴には残る。一度入った値は、取り替えるしかない
- **秘密の規則を、Pull Request の実行に渡さない**。だれでも出せる Pull Request のコードが、規則を読み出せてしまう
- **当たりの中身をログに出さない**。検査のログも公開で、ログが漏れの場所になる
- **既定の規則を写して固定する**。道具の更新で規則が黙って減ることを防ぎ、変わった分を差分で読める
- **例に使ってよい値を限る**。例だけを通す決まりにすれば、実際の値に似た例と本物を見分けなくて済む
- **手元でも止める**。push した後に見つかると、値の取り替えが要る。commit の前なら、書き直すだけで済む

細かい仕様は [漏れの検査](../../specifications/leak-check.md) と [1 回の探し](../../specifications/leak-scan.md) にある。
