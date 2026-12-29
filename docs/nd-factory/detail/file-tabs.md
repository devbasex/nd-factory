---
covers:
  - "apps/web/src/screens/local/editor-open-files.ts"
  - "apps/web/src/screens/local/editor-files.tsx"
  - "apps/web/src/screens/local/editor-file-view.tsx"
  - "apps/web/src/screens/local/editor-file-label.tsx"
---
# ファイルのタブの作り

[開いたファイル 1 つをタブ 1 つにする設計](../editor-tabs.md#タブ) の作り。

- **開いているファイルは、部品の外の置き場 `screens/local/editor-open-files.ts` がセッションごとに 1 つ持ち、Dockview のタブは、全部のセッションの一覧（`useOpenFiles`）に合わせて出し入れする**（`layout-sync.ts` の `syncFiles`）。「×」・確認の後・セッションの削除など、どこで閉じても、置き場から消えたファイルのタブが外れる。隠す・動かす・会話のタブを閉じる・幅が 640 px か 1024 px を跨ぐ、のどれでも書きかけは残る。残す範囲と消すときは [エディターのパネル](web-panels.md#エディターのパネル) にある
- **一覧は、タブに出す値が変わったときだけ替える**。本文を打つたびに枠の全体を描き直さないためである
- **タブの id は、通し番号の `editor:<番号>` にする**。ファイルの名前と場所を、DOM の id・覚える配置・URL に出さないためである。プレビューのタブは、次に開いたファイルが同じ id を引き継ぐので、同じ場所で中身だけが替わる
- **中身は、会話のタブから離して枠が描く**（`ui/frame/frame-file.tsx`・`screens/local/editor-file-view.tsx`）。会話のタブを閉じても残すためである。見えているタブだけを描き、読んでいた位置とカーソルは置き場に残して、見えたら戻す。ほかに本文が無い間は、見えているファイルのタブが読み飛ばしの行き先（`#main`）と本文の上の帯を持つ
- **接続は、ファイルが 1 つでも開いているセッションの分を、枠が 1 度だけ描く `OpenFilesKeeper`（`screens/local/editor-files.tsx`）が保つ**。どのタブを見ているか・どの幅かに関わらないので、張り直さない。閉じるときの確認もここが出す
- **閉じる操作は、どれも置き場の `closeOpenFile` を通す**。変更があれば、そのファイルを前に出してから聞く。URL が指していたファイルを閉じたら、同じペインで次に選ばれたタブへ移り、何も残っていなければ R2 の一覧へ移る
- **`?panel=editor` は、そのセッションで最後に見たファイルに読み替える**（`dock-places.ts` は `files:<コンテナ>` とだけ覚える）。ファイルのタブへフォーカスが移ったら、最後に見たファイルをそれに替え、URL をそのセッションの `?panel=editor` に置き換える。別のセッションのファイルへ移っても、進捗を合わせる会話は替えない
- **開いているファイルが無いまま `?panel=editor` に来たら、サイドバーをリポジトリにし、URL を会話に置き換える**。見るのは URL が替わったときだけで、最後のファイルを閉じたときには動かさない。640 px 未満は、最後に開いた会話を端末に残してからリポジトリのページへ移る
- **ファイルのタブは、覚える配置に書かない**（`kept-layout.ts` の `keepLayout`）。前の版の配置に残る `editor:<コンテナ>` と `editor` は、読むときにそのパネルだけを外す
- **エディターを読むだけにするかは、会話の部品でなく、セッションの一覧の今の会話の状態から引く**（`session-list.ts` の `currentConversation`）。会話が隠れている間も、会話のタブを閉じた後も、[AI の作業中は読むだけにすること](session-editor.md#ai-が編集しているファイル)が届く

会話から開いて直し、閉じるまでの流れと、ペインと幅を移っても書きかけと接続が残ることは `e2e/editor-panel.spec.ts` が確かめる。置き場は `test/editor-open-files.test.tsx`、保存・AI の変更とのぶつかり・閉じるときの確認の表示は `test/editor-edit.test.tsx`、判断資料と差分のファイルの名前から開く場所は `test/editor-open.test.tsx` が確かめる。
