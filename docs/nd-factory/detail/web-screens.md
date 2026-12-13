---
covers:
  - "apps/web/src/screens/approval-detail.tsx"
  - "apps/web/src/screens/approvals.tsx"
  - "apps/web/src/screens/audit.tsx"
  - "apps/web/src/screens/conversation.tsx"
  - "apps/web/src/screens/execution.tsx"
  - "apps/web/src/screens/organizer-chat.tsx"
  - "apps/web/src/screens/organizers.tsx"
  - "apps/web/src/screens/project-new.tsx"
  - "apps/web/src/screens/project-settings.tsx"
  - "apps/web/src/screens/question.tsx"
  - "apps/web/src/screens/sprint-detail.tsx"
  - "apps/web/src/screens/sprint-start.tsx"
  - "apps/web/src/screens/sprints.tsx"
  - "apps/web/src/screens/usage.tsx"
  - "apps/web/src/screens/shared/currency.ts"
  - "apps/web/src/screens/shared/form.ts"
  - "apps/web/src/screens/shared/settings-action.ts"
  - "apps/web/src/screens/shared/sprint-keys.ts"
  - "apps/web/src/screens/shared/decision.tsx"
  - "apps/web/src/screens/shared/settings-parts.tsx"
---
# 業務の画面

開発を始め、進みを読み、承認し、問いに答えるための画面である。見本のデータで始めから終わりまで操作できる。API がつながっているのは、オーガナイザーの一覧のうち手元のマシンの部分だけである。

## モジュールの構成

| まとまり | 場所（`screens/`） | 責務 |
| --- | --- | --- |
| オーガナイザー | `organizers.tsx`・`organizer-chat.tsx`・`conversation.tsx` | 最初の画面。一覧と会話 |
| 承認と問い | `approvals.tsx`・`approval-detail.tsx`・`question.tsx`・`shared/decision.tsx` | 待っているものの一覧、材料を読んで決める |
| スプリント | `sprints.tsx`・`sprint-start.tsx`・`sprint-detail.tsx` | 始める・読む・取り消す |
| プロジェクト | `project-new.tsx`・`project-settings.tsx` | 作る・リポジトリ・割り当ての移し・閉じる |
| チームの管理 | `execution.tsx`・`usage.tsx`・`audit.tsx` | 実行の場所・費用・操作の記録 |
| 設定の部品 | `shared/` の残り | 保存の流れと入力の形をそろえる |

チームと自分の設定の画面は [利用者とチーム](users-and-teams.md)、手元の会話は [手元の会話の画面](local-conversation.md) が受け持つ。

## 承認の流れ

1. 待っているものの一覧に、承認の依頼と問いが、プロジェクトをまたいで並ぶ
2. 開くと、判断に要る材料が 1 画面に出る
3. 承認か差し戻しを選び、確認して確定する
4. 確定のときに、読んだ材料の版を一緒に送る。材料が変わっていれば確定せず、読み直させる

承認待ちの一覧は、会話とは別の画面として残す。会話に流れた依頼を読み落としても、ここで見つかる。

## 異常系

| 起きたこと | 扱い |
| --- | --- |
| API がまだ無い（本番） | 使えないと示す。空の一覧を出すと、待っているものが無いと誤解させる |
| ほかの人が先に答えた | その答えを示し、確定のボタンを外す |
| 権限が足りない | ボタンを出さないか、理由を添えて押せなくする。判定はサーバーが行う |
| 読み直しに失敗した | 前の内容を残し、新しくないことを示す |

## 決めたことと理由

- **最初の画面を、オーガナイザーの一覧と会話にする**。手元の Claude Code と同じく、会話しながら進められるようにする
- **手数を数えて守る**。始める・承認する・答えるに要る手数に上限を決め、e2e が数える。画面を直すうちに手数が増えることに気づける
- **会話の文で承認を確定しない**。「承認します」という文は、何を承認したかが決まらない。承認の画面へのリンクを出し、材料を見て確定させる
- **決める画面の部品を、承認と問いで共有する**。確認と、つながらないときの扱いが 2 通りにならない
- **金額は通貨とともに出し、合計を通貨ごとに分ける**。違う通貨を足した数には意味が無い
- **設定は、読んだときの版を添えて送る**。画面を開いている間に別の人が変えていたら、上書きせずに読み直させる

## これから作るもの

どれも画面と操作の形はあり、サーバーの側が無い。

- プロジェクト・リポジトリの登録・割り当ての移し
- スプリントの開始・一覧・詳細・取り消し
- 承認の依頼と問い
- サービスが立てるオーガナイザーとの会話
- 実行の設定・費用・操作の記録の読み出し
- GitHub App を入れる画面。ここだけは画面もまだ無い

画面ごとの項目は [画面の設計](../../design/screens.md) にある。
