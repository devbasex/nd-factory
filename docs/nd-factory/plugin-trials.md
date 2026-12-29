# プラグインの試作の記録

[プラグイン](plugins.md) の設計を決めるために、本物の Claude Code で試したことと結果と、読んだ [公式の仕様](#公式の仕様) である。まだ見ていないことは、それぞれの表に書く。

## 形を決めるための試作

2026-12-27 に、セッションのコンテナ（Linux）の中で、本物の Claude Code 2.1.358 を使って試した。コードは残していない。プラグイン・Skill・標準入出力の MCP サーバーは、決まった符号を返す作り物である。

**認証とモデルの組は 2 つに分けた。** 本物のトークンが手元に無いためである。

| 組 | 認証 | モデル |
| --- | --- | --- |
| A | `CLAUDE_CODE_OAUTH_TOKEN` に作り物の値。`claude auth status` は `oauth_token` と答えた | 偽の Claude の API。決めた道具を 1 回ずつ呼ばせる |
| B | このセッションの普段のログイン（claude.ai） | 本物のモデル（`claude-opus-5-6`） |

| 試したこと | 組 | 結果 |
| --- | --- | --- |
| 公式のコマンド（`claude plugin install`・`claude mcp add --scope user`）と `skills/` への配置を、対話なしで 1 つずつ行う | A | 3 つとも終了コード 0。会話から、プラグインの Skill と単独の Skill を呼び出せ、MCP サーバーは `2 + 40` に `42` を返した |
| 同じ 3 つを、設定の置き場に何も書かず、`--plugin-dir` のフォルダと `--mcp-config` で渡す | A | 3 つとも使えた。空の設定の置き場に替えても、同じように使えた |
| 日本語の文で頼み、3 つを使わせる | B | モデルが自分で 3 つを選んで呼び、3 つの符号を正しく返した |
| 利用者の範囲に入れた後、設定の置き場を、NDF が作る別のアカウントの形に替える（プラグインの置き場と `settings.json` へのリンク・そろえた MCP サーバーの登録） | A | 共有の `skills` へのリンクがあれば、3 つとも使えた。**アカウントの側に自分の `skills` フォルダがあると、Skill だけが `Unknown skill` になった** |
| 会話の途中で、公式のコマンドと `skills/` で利用者の範囲に足す | A | 3 つとも、次の発言から使えた |
| 何も無いフォルダで会話を始め、途中で、Skill と MCP サーバーを持つプラグインを置く | A | 始め直さず、次の発言から両方を使えた |
| 途中でフォルダを消す | A | 次の発言から両方とも使えなくなり、MCP サーバーのプロセスも終わった |
| 途中でフォルダの中身を差し替える | A | 新しい中身が使われた（`/clear` の後の会話で見た） |
| 読み込み済みのプラグインの中へ、Skill を足す | A | **現れなかった**。1 つずつ別のフォルダにすると現れた |
| 入っているプラグインと同じ名前のものを、`--plugin-dir` で渡す | A | **黙って置き換わった** |
| 読み取り専用のフォルダを渡す | A | 使えた |
| `.mcp.json` の `${名前}` に、環境変数の値を渡す | A | 渡った。設定のファイルに値は残らなかった |
| 引数を付けずに始める（ワーカーの役） | A | 入れたものは見えなかった |
| 同じコマンドの MCP サーバーを、`--mcp-config` とプラグインの両方に置く | A | プラグインの側はつながらなかった。重複として 1 つだけになる |

## 時期が「順の 1」のもののうち、本物の認証が要らない 2 つ

2026-12-28 に、使い捨てのコンテナ（Linux）で、本物の Claude Code 2.1.358 の対話の会話を、組 A の形（作り物のトークンと偽の Claude の API）で動かして試した。

| 試したこと | 見込み | 結果 |
| --- | --- | --- |
| 長い会話（使った量の申告が 150,000 と 400,000 トークン）の途中で、MCP サーバーを持つプラグインを足す | 保留され、`/reload-plugins` を打つまで使えないことがある | **違った。** 既定の設定では保留されず、次の発言から使えた。道具の一覧を後から読むので、会話の読み直しが起きないためである |
| 道具を後から読む機能を切り（`ENABLE_TOOL_SEARCH=false`）、短い会話と長い会話（150,000 トークン）の途中で同じものを足す。短い会話では消すことも試す | 同上 | 足したものは、どちらの長さでも保留され、そのプラグインの Skill も使えなかった。消したものも保留され、使え続けた。**`/reload-plugins` だけでは効かず**、「`--force` を付ければ適用する」と出た。`/reload-plugins --force` の後は、足したものも消したものも効いた（短い会話） |
| 管理の設定（`managed-settings.d` のファイル）で `ndf@ai-plugins` を真にし、`ndf` という名前の別のフォルダを `--plugin-dir` で渡す | インストールした `ndf` が使われ、フォルダは読まれない | 見込みどおり。管理の設定を外すと、フォルダのほうに黙って置き換わった。`ndf` をインストールしていなくても、フォルダは読まれなかった |
| 管理の設定を置いたまま、`claude plugin update ndf@ai-plugins` を打つ | — | 終了コード 0。NDF の更新は止まらない |
| 管理の設定を置いたときの、ほかの変化 | — | 組み込みの `cc-plugin-sec-default` が「required by your org」として有効になった。利用者が入れたプラグインから、会話の中身と設定を守るものである。ファイルを外すと消えた |

対話でない会話（`claude -p`）では、途中で足したフォルダは読み込まれなかった。セッションの会話は対話なので、影響しない。

## 本物のアカウント 2 つでの切り替え

2026-12-28 に、セッションのコンテナ（Linux）で、本物の Claude Code 2.1.358 と本物のモデル（`claude-opus-5-6`）を使って試した。Skill 1 つと標準入出力の MCP サーバー 1 つを持つ作り物のプラグインを、書き込みの権限を外したフォルダに置き、`--plugin-dir` で渡した。会話は対話でない形（`claude -p`）で動かした。

| 試したこと | 結果 |
| --- | --- |
| NDF が登録した 1 つ目のアカウント（claude.ai のログイン）で、プラグインの名前を挙げずに日本語で頼む | モデルが自分で Skill と MCP の道具を選んで呼び、2 つの値を正しく返した |
| 設定の置き場を 2 つ目のアカウントに替え、同じ会話を再開して、調べ直すよう頼む | 同じ Skill と道具をもう一度呼び、同じ値を返した |

`CLAUDE_CODE_OAUTH_TOKEN` に本物の値を入れる組は試していない。会話は登録したアカウントのログインで動き、中継はこの変数を渡さない（[account-auth.md](account-auth.md)）ので、会話では使われない。

## 実在のプラグインを読み取り専用のフォルダから動かす

2026-12-28 に、使い捨てのコンテナ（Linux。`--cap-drop ALL`）で、本物の Claude Code 2.1.358 と偽の Claude の API を使って試した。公開のリポジトリの決まった SHA を、`session.sh` の `plugin-fetch` と `plugin-place` で置き、同じ中身を書けるフォルダに写したものと比べた。会話は対話でない形（`claude -p`）で動かした。

| 試したもの | 読み取り専用 | 書けるフォルダ |
| --- | --- | --- |
| npm の依存を、起動のたびに自分のフォルダへ入れるもの（公式の一覧の `fakechat`。起動が `bun install && bun server.ts`） | **動かない。** `node_modules` を作れず（`EACCES`）、MCP サーバーがつながらない | 動く。道具を呼べた |
| npm の依存を持ち、フックのファイルにまとめ済みのもの（`vercel`） | 動く。会話の始まりのフックが、どれも成功した | 同じ |
| LSP サーバーを持つもの（公式の一覧の `pyright-lsp`） | 動く。LSP の道具が、関数の型を返した。言語サーバーの本体は、コンテナに別に入れた | 同じ |
| モッドを持つもの（公式の一覧の `claude-security` と `code-modernization`） | 読み込まれた。端末の表示に出る動きは見ていない | 同じ |

- 動かないのは、自分のフォルダに書く形だけだった。`plugin_catalog.get` は、この形を足せないものとして返す。公式の一覧のリポジトリで本物の GitHub を読むと、`discord`・`fakechat`・`imessage`・`telegram` の 4 件が当たった
- Claude Code は、`--plugin-dir` で渡したプラグインの依存を入れない。`vercel` は `bun.lock` を持つが、書けるフォルダでも `node_modules` はできなかった。依存をまとめず、入れる手順も持たないものは、書けるフォルダでも動かない。この形は、宣言だけからは見分けられない
- LSP サーバーは、言語サーバーの本体（`pyright-langserver` など）がセッションに無ければ動かない。プラグインは本体を持たない

## 非公開のリポジトリを別の PC で取得する

2026-12-28 に、非公開のリポジトリの Skill を、セッションのコンテナで、`plugin-fetch` を使って取得した。別の PC の代わりに、前の取得を何も持たない、空の `HOME` で打った。物理的に別の PC では試していない。

| 試したこと | 結果 |
| --- | --- |
| 読める GitHub のログインがある | 取得できた。取得したものを、GitHub のログインの無い別のコンテナに `plugin-place` で置くと、Claude Code の会話で Skill を呼べた |
| GitHub のログインが無い（空の `HOME` と、別のコンテナの両方） | 取得できず、入力を待たずに終了コード 1 で終わった。その PC でだけ使えない |

## 動いている会話のまま新しい中身に差し替える

2026-12-29 に、使い捨てのコンテナ（Linux。`--cap-drop ALL`）で、本物の Claude Code 2.1.358 の対話の会話を、偽の Claude の API で動かして試した。nd ランタイムが `session_plugins` の SHA の変更を受けて置き直す所から通した。会話は、差し替える前に、どの中身も 1 回ずつ使っている。

| 試したこと | 結果 |
| --- | --- |
| フォルダの名前も同じまま、Skill の文を変えた新しい SHA にする | **効かないことがある。** 次の発言から効く回と、20 秒待ってから 25 回呼んでも古い文のままの回があった。Claude Code の記録では、読み直しのきっかけはフォルダの一覧の変化だった。消してから置き直すまでを一覧の変化として見つけられないと、気付かないとみられる |
| フォルダの名前を中身ごとに変えて（`<名前>@<ハッシュ>`）、同じことをする | 新しい SHA と前の SHA を行き来する 12 回とも、次の発言から効いた。`/clear` も始め直しも要らない |
| フォルダの名前を変える更新で、Skill を 1 つ増やし、MCP サーバーを別の名前のものに替える | 増えた Skill と新しい MCP の道具を呼べ、前の道具は「無い」と返った |
| 同じ形で、前の SHA へ戻す | 次の発言から前の Skill の文と前の MCP の道具に戻り、増えた Skill は無くなった |

この確かめは、`apps/nd-runtime/test/session-plugins.integration.test.ts` に残した。道具を後から読む機能を切った会話（`ENABLE_TOOL_SEARCH=false`）では試していない。MCP サーバーが替わる更新は、追加と削除と同じく保留されうる。

## 公式の仕様

2026-12-27 に、原文を読み直した。

| 分かったこと | 出所 |
| --- | --- |
| プラグインは、Skill・コネクタ・コマンド・エージェントを束ねて 1 回で入れる。Skill とコネクタは単独でも足せる | [概要](https://claude.com/docs/extend/overview) |
| 「プラグイン」の 1 ページにまとまっている。自分のものが先に並び、Skill とコネクタに絞れ、公開のものに `Verified` か `Community` が付く | [変更の記録](https://claude.com/changelog/plugins-page) |
| プラグインを消しても、束ねたコネクタの接続は切れない。Skill もプラグインとして扱う | [ヘルプ](https://support.claude.com/en/articles/17740565-manage-plugins-skills-and-connectors-from-one-plugins-page) |
| 「追加」から、Git のリポジトリのマーケットプレイスと、プラグインのファイルを足せる | [プラグイン](https://claude.com/docs/plugins/overview)・[Skill](https://claude.com/docs/skills/how-to) |
| 一覧に無いコネクタは、URL で足す | [文書](https://claude.com/docs/connectors/custom/add-unlisted) |
| 組織からの配り方は、`Not available`・`Available to install`・`Installed by default`・`Required` の 4 段階 | [管理](https://claude.com/docs/plugins/admin) |
| `Verified` は、安全の監査や動きの保証ではない | [印](https://claude.com/docs/connectors/verification) |
| claude.ai で入れたプラグインは、`CLAUDE_CODE_OAUTH_TOKEN`・`ANTHROPIC_AUTH_TOKEN`・`apiKeyHelper` で認証した端末の会話には届かない | [読み込み](https://code.claude.com/docs/en/plugins/loading#sign-in-requirements-for-terminal-sync) |
| claude.ai のコネクタも、`claude setup-token` のトークンや API キーの会話には届かない。同じ相手の MCP サーバーは、優先の高い 1 つだけがつながる | [MCP](https://code.claude.com/docs/en/mcp) |
| `--plugin-dir` に、プラグインを並べたフォルダを渡せる。対話の会話では、途中で足した・消したフォルダも読み込む | [作り方](https://code.claude.com/docs/en/plugins/create#load-a-folder-of-plugins) |
| 名前が重なると、管理の設定・`--plugin-dir`・インストール済み・`skills/` の順に 1 つだけを読む | [読み込み](https://code.claude.com/docs/en/plugins/loading#name-conflicts) |
| インストール・更新・有効と無効のコマンド | [コマンド](https://code.claude.com/docs/en/plugins/cli-reference) |
| プラグインは利用者の権限で任意のコードを動かせる。フック・モニター・MCP サーバー・LSP サーバーはサンドボックスの外で動き、許可の決まりは AI の呼び出しにだけ掛かる | [安全](https://code.claude.com/docs/en/plugins/security) |
| Skill の置き場と、プラグインの Skill が `<プラグイン>:<Skill>` の名前になること | [Skill](https://code.claude.com/docs/en/skills) |
| MCP Registry はプレビューで、認証なしで読める。稼働の保証は無く、1 時間に 1 回ほど取得して保存する使い方を求める | [Registry](https://modelcontextprotocol.io/registry/registry-aggregators) |
| `marketplace.json` は、第三者のプラグインを段階的に外す | [claude-plugins-official](https://github.com/anthropics/claude-plugins-official) |
