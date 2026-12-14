# 用語集: 利用者とチーム（`identity`）

この文書は `docs/nd-factory/glossary.json` から作る。手で直さない。索引は `docs/nd-factory/glossary.md` にある。

利用者・ログインの組・チーム・席・委任・利用者の設定

| 語 | 識別子 | 意味 | 廃止した語 | 廃止した識別子 | SSOT |
| --- | --- | --- | --- | --- | --- |
| チーム | — | プロジェクトを割り当てる単位で、席を持つ人の集まり。個人で使う人は 1 人のチーム | — | — | `docs/nd-factory/design.md` |
| 席 | — | 利用者がチームに属すること。役割（持ち主・メンバー。新しい画面では「オーナー」「メンバー」と出す）を持つ | — | — | `docs/nd-factory/design.md` |
| 最後の持ち主 | — | チームの持ち主の席のうち、外す・メンバーにする・本人が抜けると持ち主の席が 0 になる席。ほかに持ち主の席が無い持ち主の席である。その操作は 409 `last_owner` で拒む | — | — | `docs/nd-factory/detail/users-and-teams.md` |
| 委任 | — | 利用者が AI のエージェントか連携するシステムへ、範囲と期限を決めて自分の操作を任せること。承認の確定は含まない | — | — | `docs/nd-factory/design.md` |
| 連携ログイン | — | アカウントに登録した IdP のサインイン手段。解除には `logins.delete` を使う。端末のログインのキャッシュを消すこととは別の操作 | — | — | `docs/nd-factory/detail/signin.md` |
| 招待 | — | チームの持ち主が、ある人をチームの席へ招く申し出。受けると席になる。受けた・取り下げた・期限を過ぎた招待からは席を作らない | — | — | `docs/nd-factory/detail/users-and-teams.md` |
| GitHub のサインインの仲介 | — | GitHub の OAuth を OIDC の IdP の形に包み、利用者プールへ GitHub のサインインを渡す API の側の関数。GitHub の認可コードと access token を通し、ID token への署名と属性の組み立てだけを足す | — | — | `docs/nd-factory/detail/signin.md` |
| 仲介の署名の鍵 | — | GitHub のサインインの仲介が ID token に署名する KMS の非対称の鍵。設定のファイルの枠ごとにスタックが作り、秘密鍵は KMS の外へ出ない | — | — | `docs/nd-factory/detail/signin.md` |
| ログインの連携の解除 | — | 利用者が、IdP のアカウント（ログイン）と nd-factory の利用者との連携を解除し、そのログインの Cognito の利用者を消す操作（unlink。`logins.delete`）。動詞では「連携を解除する」と書く。最後の 1 つのログインの連携は解除できない | ログインの外し | — | `docs/nd-factory/detail/signin.md` |
| 解除の予約 | — | ログインの連携を解除する要求が、Cognito を呼ぶ前に利用者ごとに 1 つだけ取る行。解除するログインと、最後のログインを残す条件を確保し、解除が確定したときにだけ消える。結果の分からない解除が残る間は、ほかのログインの連携を解除できない。予約の中の実行のリース（lease）は、Cognito を呼んでよい実行を 1 つに限る期限付きの権利で、期限が過ぎると同じログインの連携を解除する別の要求が引き継ぐ | 外しの予約 | — | `docs/nd-factory/detail/signin.md` |
| 結果の照会 | — | ログインの連携の解除のアイテムに `result_only` を付けた送り直し。同じ冪等キーの保存済みの結果を読むだけで、連携の解除を実行しない | — | — | `docs/nd-factory/detail/core.md` |
