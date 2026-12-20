# 用語集: 利用者とチーム（`identity`）

この文書は `docs/nd-factory/glossary.json` から作る。手で直さない。索引は `docs/nd-factory/glossary.md` にある。

利用者・ログインの組・チーム・席・委任・利用者の設定

| 語 | 識別子 | 意味 | 廃止した語 | 廃止した識別子 | SSOT |
| --- | --- | --- | --- | --- | --- |
| チーム | — | プロジェクトを割り当てる単位で、席を持つ人の集まり。個人で使う人は 1 人のチーム | — | — | `docs/nd-factory/design.md` |
| 席 | — | 利用者がチームに属すること。役割（オーナー・メンバー。設計の文書の「持ち主」はオーナー）を持つ。フロントでは「メンバー」と出し、席を外すことは「メンバーを削除」と出す | — | — | `docs/nd-factory/design.md` |
| 最後のオーナー | — | チームのオーナーの席のうち、削除する・メンバーにする・本人が抜けるとオーナーの席が 0 になる席。ほかにオーナーの席が無いオーナーの席である。その操作は 409 `last_owner` で拒む。設計の文書では「最後の持ち主」とも書く | — | — | `docs/nd-factory/detail/users-and-teams.md` |
| アカウント | — | 設定の 4 つの区分（アカウント・所有PC・チーム・ndf設定）の 1 つで、本人に 1 回設定すれば、どの PC からも使えるもの（一般・サインイン方法・通知・シークレットなど）を置く所（R14 `/me`）。Claude や GitHub のアカウントとは別のもので、そちらは「Claude アカウント」「GitHub のアカウント」と書く | — | — | `docs/nd-factory/detail/web-screens.md` |
| 委任 | — | 利用者が AI のエージェントか連携するシステムへ、範囲と期限を決めて自分の操作を任せること。承認の確定は含まない。フロントでは「Personal Access Token」と出す | — | — | `docs/nd-factory/design.md` |
| Personal Access Token | — | 委任のフロントでの名前。AI などの外部のツールが、発行した人の代わりに nd-factory を操作するためのもので、範囲と期限を選んで発行し、値は 1 度だけ表示する。日本語のフロントでも訳さず、このつづりで出す。コードの識別子と API の名前は `delegations` のまま | — | — | `docs/nd-factory/detail/web-routes.md` |
| 連携ログイン | — | アカウントに登録した IdP のサインイン手段。解除には `logins.delete` を使う。端末のログインのキャッシュを消すこととは別の操作 | — | — | `docs/nd-factory/detail/signin.md` |
| 招待 | — | チームの持ち主が、ある人をチームの席へ招く申し出。受けると席になる。受けた・取り下げた・期限を過ぎた招待からは席を作らない | — | — | `docs/nd-factory/detail/users-and-teams.md` |
| GitHub のサインインの仲介 | — | GitHub の OAuth を OIDC の IdP の形に包み、利用者プールへ GitHub のサインインを渡す API の側の関数。GitHub の認可コードと access token を通し、ID token への署名と属性の組み立てだけを足す | — | — | `docs/nd-factory/detail/signin.md` |
| 仲介の署名の鍵 | — | GitHub のサインインの仲介が ID token に署名する KMS の非対称の鍵。設定のファイルの枠ごとにスタックが作り、秘密鍵は KMS の外へ出ない | — | — | `docs/nd-factory/detail/signin.md` |
| ログインの連携の解除 | — | 利用者が、IdP のアカウント（ログイン）と nd-factory の利用者との連携を解除し、そのログインの Cognito の利用者を消す操作（unlink。`logins.delete`）。動詞では「連携を解除する」と書く。最後の 1 つのログインの連携は解除できない。フロントではログインを「サインイン方法」と出す | ログインの外し | — | `docs/nd-factory/detail/signin.md` |
| ログインの移し | — | 別の空の利用者に結ばれた連携ログインを、つなぐ流れで認証し直して今の利用者へ移し、空の利用者を消すこと（`logins.create`）。移しの元に席・PC などが残っていれば、残っているものを示して拒む（409 `login_not_movable`）。フロントでは「統合」と出す | — | — | `docs/nd-factory/detail/signin.md` |
| 許可されたドメイン | — | 利用者が、外部のリンクを確認のダイアログを出さずに新しいタブで開いてよいと登録したドメイン。利用者ごとにサーバーに置き、`https:` でホスト名が完全に一致するときだけ効く。`*.example.com` はサブドメインも含む | — | — | `docs/nd-factory/detail/users-and-teams.md` |
| 空の利用者 | — | 移すログインのほかに、席・PC・ほかのログイン・連携の解除の予約・委任・通知と通知先・そのほかの行を持たない利用者。ログインの移しの元にできる | — | — | `docs/nd-factory/detail/signin.md` |
| 初めてのサインインの案内 | — | 初めて見るログインでサインインしたとき、利用者を作らずに、既に別の方法で使っているならそちらで入って設定で連携するよう案内するページ。「新しく始める」を選んだときだけ `sessions.create` に `start_new` を付けて利用者を作る（409 `first_signin`） | — | — | `docs/nd-factory/detail/signin.md` |
| 解除の予約 | — | ログインの連携を解除する要求が、Cognito を呼ぶ前に利用者ごとに 1 つだけ取る行。解除するログインと、最後のログインを残す条件を確保し、解除が確定したときにだけ消える。結果の分からない解除が残る間は、ほかのログインの連携を解除できない。予約の中の実行のリース（lease）は、Cognito を呼んでよい実行を 1 つに限る期限付きの権利で、期限が過ぎると同じログインの連携を解除する別の要求が引き継ぐ | 外しの予約 | — | `docs/nd-factory/detail/signin.md` |
| 結果の照会 | — | ログインの連携の解除のアイテムに `result_only` を付けた送り直し。同じ冪等キーの保存済みの結果を読むだけで、連携の解除を実行しない | — | — | `docs/nd-factory/detail/core.md` |
| 1 人だけのチーム | — | ndf-home のリポジトリを置く専用のチーム。席は本人の 1 つだけで、招待もプロジェクトの割り当ての移しもできない。印はチームの作成でだけ付く。席が 1 つの普通のチームとは違う | — | — | `docs/nd-factory/detail/work-repository.md` |
| 検証用の利用者 | — | オーガナイザーが実機の PC での確認にだけ使う、検証環境の利用者。検証用の PC と検証用のリポジトリだけを持ち、ほかのチームに入らない。オーナーの利用者とは別のもの | — | — | `docs/nd-factory/verification-machines.md` |
| 試験用アカウント | — | オーガナイザーが検証環境のフロントを確認するためだけに使う、専用の GitHub アカウントと、それでサインインする利用者。実際のチームの席と組織のリポジトリの権限を持たない。利用者の「アカウント」とは別に、nd-factory 自体の開発で使う | — | — | `docs/nd-factory/verification-browser.md` |
| 対話の言語 | — | セッションの AI が応答する言語。利用者が設定の「アカウント」で、フロントの表示の言語とは別に選ぶ。選んでいなければフロントの表示の言語に従う。nd-factory の値を正として、セッションを始めるたびに Claude Code の language 設定へ渡し、会話の始まりに「（言語）で応答してください」と伝える | — | — | `docs/nd-factory/detail/users-and-teams.md` |
| 退会 | — | 利用者が設定の「アカウント」から自分を消す操作（`users.delete`）。利用者の行・連携ログイン・席・Cognito の利用者をすぐ消し、PC・手元の会話・通知・シークレットなどの残りは定期ジョブが消す。監査ログは残るが、主体を ID だけで持つので名前を引けなくなる。ほかにオーナーのいないチームがあれば 409 `last_owner` で拒む | — | — | `docs/nd-factory/detail/users-and-teams.md` |
| チームの削除 | — | チームのオーナーが、設定の「チーム」からチームを消す操作（`teams.delete`）。チームの行と席をすぐ消し、招待・GitHub App の導入・チームのシークレットなどの残りは定期ジョブが消す。プロジェクトが割り当てられていれば 409 `team_has_projects` で拒む | — | — | `docs/nd-factory/detail/users-and-teams.md` |
