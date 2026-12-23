# 用語集: 手元の会話（`local`）

この文書は `docs/nd-factory/glossary.json` から作る。手で直さない。索引は `docs/nd-factory/glossary.md` にある。

Claude セッション・手元の会話・会話の項目・手元の入力・共有ディレクトリ・nd ランタイムの会話の機能

| 語 | 識別子 | 意味 | 廃止した語 | 廃止した識別子 | SSOT |
| --- | --- | --- | --- | --- | --- |
| 所有PC | — | 設定の 4 つの区分（アカウント・所有PC・チーム・ndf設定）の 1 つで、自分が登録した PC（手元のマシン）を選び、登録・動作環境・登録の解除を行う所。PC はチームでなく本人に結ぶので、チームの区分に置かない。設計の文書では「自分のマシン」とも書く | — | — | `docs/nd-factory/detail/web-screens.md` |
| NDF の結果 JSON | — | NDF のコマンドが標準出力へ 1 行で出す結果。成功（`ok`）か止まった（`stopped`）か・要約・項目の一覧を持ち、止まったときは止まった理由（`cause.kind`）を添える。nd ランタイムはフロントからの認証で、終了コードでなくこれを読んで進みと失敗の種類を決める | — | — | `docs/nd-factory/detail/machine-auth.md` |
| ブラウザーでの承認 | — | 会話のコマンド（`gh auth login`・`gh auth refresh`）が、コードと URL を出して待つ承認。nd ランタイムが見つけて会話の状態に添え、承認されるか期限が切れると消える | — | — | `docs/nd-factory/detail/machine-conversations.md` |
| 一時のサイドカー | — | 止まっているセッションを起こさずに片付けるため、nd ランタイムがそのセッションの Docker のサイドカーのデータのボリュームだけをマウントして起こす、ネットワークの無い Docker のコンテナ。ビルドキャッシュと閉じた Issue のテスト用コンテナを消したら消す（#1761） | — | — | `docs/nd-factory/disk-space.md` |
| 使える機能 | — | nd ランタイムが要求のたびにサービスへ送る、扱える機能の名前。サービスは、バージョンの大小でなくこの有無で、できることを決める | — | — | `docs/nd-factory/detail/runtime-update.md` |
| nd ランタイムの会話の機能 | — | 手元のマシンの nd ランタイムが持つ役目のうち、Claude Code の会話ログを読んでそのままサービスへ送り、フロントからの答えと会話を共有ディレクトリへ置くもの。インストールした利用者の OS ユーザーとして常駐し（systemd の `--user`・launchd の LaunchAgent）、コンテナを起こさない。セッションのコンテナを動かす機能とは別のプロセスで動く | — | — | `docs/nd-factory/detail/machines.md` |
| 手元の会話 | — | 手元のマシンのコンテナの中で動く、Claude Code の 1 本の会話。PC のシェルで直に起動した会話は含まない。読めるのはマシンの持ち主本人と、本人が範囲を選んだ委任だけ。フロントでは「セッション」と出す | — | — | `docs/nd-factory/detail/machines.md` |
| 続きの会話 | — | NDF の中継（`ndf relay`）が、同じセッションの中で前の会話から切り替えて始めた手元の会話。会話の ID は替わるが、フロントでは前の会話と 1 本にして見せる。つなぎは、続きの会話の行が持つ前の会話の ID（`continues`）だけである。利用者が `/clear` などで始め直した会話は含まない | — | — | `docs/nd-factory/detail/local-conversation.md` |
| 引継ぎ文書 | — | NDF の会話が、新しい会話で続けるために、利用者の指示と決定の経緯・次にやること・再開の文を書く Markdown の文書。clone の `.ndf/handoff/` に置き、Git に入れない。nd-factory は、別のコンテナの新しいセッションへ渡すため、持ち主だけが読める写しを API に持つ。nd ランタイムの hook が写して送り、始める段階 `handoff` で新しいコンテナへ置く | — | — | `docs/nd-factory/detail/session-handoffs.md` |
| 前のセッションから続ける | — | 新しいセッションのダイアログで前のセッションの引継ぎ文書を選び、新しいコンテナの clone へ置いて、その続きから始める操作。前のセッションが動いていれば停止する。同じコンテナを起こし直す「再開」とは別のもの | — | — | `docs/nd-factory/detail/session-handoffs.md` |
| 中継の指示 | — | NDF の中継（`ndf relay`）が、同じ会話を起動し直したときに最初に送る文。引継ぎ文書を書かせる文や、アカウントを替えた後に続けさせる文が当たる。人の発言ではないので、フロントでは 1 行に畳む。利用者が中継の起動に添えた文は含まない | — | — | `docs/nd-factory/detail/local-conversation.md` |
| セッションの中継 | — | セッションのコンテナでセッションを始める手順が `session` の名前で起動する NDF の中継（`ndf relay`）。人が話す会話はこの中継が起動し、hook はこの中継が起動した会話だけをセッションの一覧に出す。会話の AI が中継の外から始めた Claude Code（`claude -p` も対話の形も）は出さない | — | — | `docs/nd-factory/detail/machine-conversations.md` |
| 判断開始の値 | — | NDF が、会話の文脈の量（トークン）がここまで来たら切り替えの切りどころを考え始める値。運用上限を超えない。`ndf relay context resolve` が運用上限と一緒に返す | — | — | `docs/nd-factory/detail/machine-conversations.md` |
| 運用上限 | — | NDF の中継（`ndf relay`）が、引継ぎ文書を書かせて新しい会話へ切り替える文脈の量（トークン）。セッションのコンテナでは、Claude Code の通常の自動要約が動く量より小さくする | — | — | `docs/nd-factory/detail/machine-conversations.md` |
| 会話の状態 | — | 手元の会話が今どうなっているか。`asking`（質問への回答を待っている）・作業中・`waiting`（次の指示を待っている）・終わったの 4 つで、nd ランタイムが hook からの通知と Claude Code のプロセスの有無から決める。モデルや使用率を表すセッションの状態とは別のもの。フロントの一覧には、この値とコンテナの状態から決めた要対応・実行中・指示待ち・停止中を出す。作業中と `waiting` には、端末が選択画面の答えを待っている印を添えることがある。人が話す会話には、コマンドが待つブラウザーでの承認を添えることがある | — | — | `docs/nd-factory/detail/machine-conversations.md` |
| セッションの状態 | — | 手元の会話の、今のモデル・effort・コンテキストの量・利用上限・費用（従量のセッションだけ）など、会話ログの外の値。Claude Code が `statusLine` のコマンドに渡す値を、nd ランタイムの `statusline` が共有ディレクトリに書き、最新の 1 つだけを送る。要対応・実行中などを表す会話の状態とは別のもの | — | — | `docs/nd-factory/detail/machine-conversations.md` |
| 従量のセッション | — | Claude の使った分だけを払うセッション。API キーか、Bedrock などのクラウドの接続で動く。月額固定（Claude のサブスクリプション）のセッションと分け、費用のドルは従量のセッションにだけ出す。どちらか分からなければ、従量としない | — | — | `docs/nd-factory/detail/machine-conversations.md` |
| トークン量 | — | `ndf run` の実行が使った token の累計。入力・出力・キャッシュの書き込みの和で示し、桁の違うキャッシュの読み取りは分けて添える。会話を切り替える目安のコンテキストの量とは別のもの | — | — | `docs/nd-factory/detail/local-conversation.md` |
| 裏の作業 | — | Claude Code が応答を終えた後も動き続ける、背景のコマンドやサブエージェント。nd ランタイムは数と、初めて見つけた時刻だけを会話の状態に添える。フロントの「裏で作業中」は、これと、セッションのキューで実行中の実行の両方に出す | — | — | `docs/nd-factory/detail/machine-conversations.md` |
| 手元の入力 | — | フロントから手元の会話へ渡す答えか会話か、応答の停止。渡す先は役割がオーガナイザーの手元の会話だけ | — | — | `docs/nd-factory/detail/machine-inputs.md` |
| 入力の履歴 | — | 会話の入力欄の上下キーでたどる、その会話で人が送った文の並び。読み込んだ会話と手元の入力から作り、別には保存しない | — | — | `docs/nd-factory/detail/local-conversation.md` |
| 命令の候補 | — | 会話の入力欄の先頭で `/` を打つと出る、その会話で使える Skill と許す命令の一覧。nd ランタイムが会話ごとに送り、届かない会話では出さない | — | — | `docs/nd-factory/detail/local-conversation.md` |
| 許す命令 | — | フロントから送ったときに、nd ランタイムがセッションのコンテナの端末へ打ち込んでよい Claude Code の組み込みの命令の一覧（`/compact`・`/clear`）。contracts の 1 か所に置く。ほかの `/` の文と `!` の文は打ち込まない。端末へ打ち込む道はまだ作っていない | — | — | `docs/nd-factory/detail/machine-inputs.md` |
| 内部の行 | — | Claude Code が会話ログに書く、会話の発言でない記録の行（`attachment`・`data-flow-records`・`api-request` の系など）。会話のページでは既定で出さず、「内部の行と思考を表示」を入れたときだけ畳んで出す | — | — | `docs/nd-factory/detail/local-conversation.md` |
| 送った文の行 | — | 会話のページから送った文を、押した時点で会話の末尾に出す行。送信中・送りました・Claude が読みましたと状態だけを移し、会話ログに載った後も同じ行のまま、その発言に印を添える | — | — | `docs/nd-factory/detail/local-conversation.md` |
| 入力の出所 | — | フロントから会話へ送る文のうち、人でなく nd-factory の仕組み（エージェント）が組んだ文に付ける、どの操作から送ったかの印。付いた文は、会話では人の見出しでなく「nd-factory からの依頼」と出し、Claude に届く頭の 1 行も人の印と分ける。付いていない文は人が書いた文 | — | — | `docs/nd-factory/detail/machine-inputs.md` |
| 応答の停止 | — | フロントから、手元の会話の今の応答だけを止める操作。端末の Esc と同じで、会話と裏の作業は続く。Claude セッションのコンテナを止める「停止」とは別のもの | — | — | `docs/nd-factory/detail/machine-inputs.md` |
| ツールの実行の切れ目 | — | Claude Code の応答の途中で、一度に呼んだツールがすべて終わり、次にモデルを呼ぶ前の時点。フロントから応答の途中に送った文を、応答を止めずに会話へ渡す | — | — | `docs/nd-factory/detail/machine-inputs.md` |
| 共有ディレクトリ | — | 名前つきボリューム `nd-relay` の中の、コンテナごとのディレクトリ（`/nd-relay/<コンテナの ID>/`）。会話ログを置き、Claude Code の hook がセッションファイルを書き（`sessions/`）、nd ランタイムが収集コンテナを通してフロントからの答え（`questions/`）と文（`messages/`）を置く。開発コンテナでは、そのコンテナの中の `/opt/nd-runtime/relay/` の下に作り、会話ログは移さない | — | — | `docs/nd-factory/detail/machine-conversations.md` |
| 画像の一時置き場 | — | フロントから会話の文に添えて送る画像を、nd ランタイムが取るまで置く専用の S3 バケット。手元の入力が終わると消し、残ったものも 1 日で消える | — | — | `docs/nd-factory/detail/machine-inputs.md` |
| セッションファイル | — | nd ランタイムが入れた Claude Code の hook が共有ディレクトリの `sessions/<会話の ID>.json` に書き、会話が終わると消すファイル。会話の ID・名前・役割・起動の時刻・会話ログの絶対パス・送るかの印などを持ち、会話の中身は持たない | — | — | `docs/nd-factory/detail/machine-conversations.md` |
| 会話ログ | — | Claude Code が `~/.claude/projects/` の下に書く会話の記録（JSONL）。nd ランタイムは利用者の権限で読むだけで、書かない | — | — | `docs/nd-factory/detail/machine-conversations.md` |
| チャンク | — | nd ランタイムが 1 回に送る、会話ログの続いたバイト列。256 KB まで。送っていないバイト列のうち最後の改行までを 256 KB ごとに切り、1 行が 256 KB を超えるときはその行をバイトで切って複数のチャンクにする。中身は読まない。本文はテーブル `local` の項目に置く | — | — | `docs/nd-factory/detail/machines.md` |
| チャンクのメタデータ | — | nd ランタイムがチャンクに付ける外側の情報。ラッパーの ID・役割・会話ログの ID と世代・開始オフセット・長さ・読んだ時刻・SHA-256・直前の 4 KB の SHA-256（`prev_tail_sha256`）。サーバーが見るのはメタデータと認可だけである | — | — | `docs/nd-factory/detail/machines.md` |
| Claude セッション | — | 人がフロントで見て、指示し、承認と質問に答える単位。1 つのコンテナの中の Claude Code の会話と、そのコンテナのキューをまとめて指す。利用者が作った開発コンテナでは、会話 1 本を 1 つと数える。紛れない所では「セッション」と略す。サインインのセッション（`sessions.create`）とは別のもの | 手元のオーガナイザー | — | `docs/nd-factory/design.md` |
| AI の CLI | — | セッションのコンテナに入れる、AI のエージェントの CLI（Claude Code・Codex・Kiro）。版を固定せず、nd ランタイムがセッションを始めるときと再開するときに配布元の最新にする | — | — | `docs/nd-factory/detail/session-images.md` |
| オーガナイザー | — | nd-factory のフロントから始めた Claude セッションで、計画を見守り、起票し、`ndf run` で Issue を流す AI の役。devbasex/ai-plugins#6479 の 3 つの役（オーガナイザー・ワーカー・レフェリー）の 1 つ。プロジェクトの中で立てる「AI のオーガナイザー」とは別のもの | 開発役 | — | `docs/operations/develop-with-nd-factory.md` |
| 新しいセッション | — | プロジェクトとマシンを選び、専用のコンテナを用意して Claude セッションを始める操作。フロントでは「コンテナを起動」と書かない | — | — | `docs/nd-factory/design.md` |
| 開始のページ | — | 新しいセッションの準備が終わった会話のページに出す、最初の作業の選び方。リポジトリの状態から次にすることを 1 つ勧め、ほかの作業と並べる。押すと指示の文が入力欄に入るだけで、送らない。ほかのセッションを開く勧めではそのセッションへ移り、停止中のセッションを再開する勧めではその場で再開を始めて準備のページへ移り、今の空のセッションを片付ける | 開始の画面 | — | `docs/nd-factory/detail/web-screens.md` |
| 再開 | — | 停止中の Claude セッションのコンテナをもう一度動かし、会話と、停止で中断したキューと Issue の実行を続ける操作 | — | — | `docs/nd-factory/design.md` |
| 再起動 | — | 動いているセッションを、1 回の操作で停止から再開まで進める操作。停止の後の再開は、nd ランタイムから止まったと届いたときに API が指示するので、ページを閉じても進む。途中で停止か削除を押すと再開しない。nd ランタイムが自分を新しい版へ入れ替えて起き直すこと（版の更新の restarting）とは別のもの | — | — | `docs/nd-factory/detail/session-restarts.md` |
| 止める前の支度 | — | 再起動・停止・削除の前に、新しい指示を受けるのを止め、裏の処理を区切り、対話の会話の引継ぎ文書を直し、push していないコミットを push する手順。3 つの操作で同じ 1 つの手順にし、支度ごとに上限を置く | — | — | `docs/nd-factory/detail/session-restarts.md` |
| 強制モード | — | セッションの「⋯」のメニューの中のチェック。入れると、再起動・停止・削除が、止める前の支度を省いて最低限の処理（会話の ID と止めた実行の番号を残すこと）だけで進む「強制再起動」「強制停止」「強制削除」に替わる。メニューを開くたびに外れる | — | — | `docs/nd-factory/detail/session-restarts.md` |
| 要対応 | — | 人の対応を待っている状態。Claude セッションでは、自分が答えられる承認・質問・ツールの許可・ブラウザーでの承認・失敗か中断した実行があること。設定では、直さないと開発を始められない項目があること | 返事待ち | — | `docs/nd-factory/detail/local-conversation.md` |
| 会話のタイトル | — | 古い nd ランタイムが、会話の状態と一緒に送る 1 行。今の nd ランタイムは作らず、サーバーは受けても読まずに捨てる。会話の行に残っていれば、名前の無いセッションの名前へ一度だけ移す | — | — | `docs/nd-factory/detail/machine-conversations.md` |
| セッションの名前 | — | フロントから始めたセッションがいつも持つ名前。人が決めなければ、始めたときの名前を一度だけ付け、その後は人が変えるまで変わらない。空にはできず、会話の状況では変わらない | 今の状況のタイトル、自動のタイトル | — | `docs/nd-factory/detail/local-conversation.md` |
| 始めたときの名前 | — | 名前を決めずに始めたセッションに API が付ける「<リポジトリの名前> <始めた時刻>」の名前。時刻は持ち主の時刻帯の YYYY-MM-DD HH:mm | — | — | `docs/nd-factory/detail/local-conversation.md` |
| 指示待ち | — | Claude セッションが、次の指示を待っている状態（英語は Awaiting input）。質問への答えを待つ「回答待ち」と、キューの Issue がスロットの空きを待つ「順番待ち」とは分ける | アイドル | — | `docs/nd-factory/detail/local-conversation.md` |
| 待機モード | — | セッションのコンテナで、進捗のパネルの「進行中」と「順番待ち」がどちらも空のまま 50 分たったときに、計画の見張りとバトラーを止めて休む状態（英語は Standby）。オーガナイザーの会話は起動したまま人の入力を待ち、人が文を送るか答えると解ける | — | — | `docs/nd-factory/detail/session-restarts.md` |
| 停止中 | — | Claude セッションのコンテナが止まっているか、会話が終わった状態。会話は読め、再開すると続けられる | — | — | `docs/nd-factory/detail/local-conversation.md` |
| 停止に失敗 | — | Claude セッションのコンテナを止める指示が失敗した状態。コンテナと中の計画・ndf run・バトラーが動いたままのことがあるので、停止中と分けて出し、もう一度止められるようにする | — | — | `docs/nd-factory/detail/local-conversation.md` |
| 起動に失敗 | — | Claude セッションのコンテナを始めるか再開する指示が失敗した状態。停止中と分けて出し、失敗の理由と再開を添える | — | — | `docs/nd-factory/detail/local-conversation.md` |
| 過去のセッション | — | 停止中で、コンテナが残っている Claude セッションを 1 コンテナ 1 行で並べ、選んでまとめて削除するページ。会話の記録と同じコンテナの前の会話は並べず、つながっていない PC のコンテナは PC ごとの件数にまとめる | — | — | `docs/nd-factory/detail/local-conversation.md` |
| おまかせ | — | 質問のカードのどの問いにも置く答え方。AI に決めさせ、決めたことを AI が決めたこととして示すよう頼む文で渡す。選んだ答えとも書いた答えとも一緒に送らない | — | — | `docs/nd-factory/detail/local-conversation.md` |
| 標準の質問 | — | Claude Code の AskUserQuestion が出す質問。NDF の外の会話とプラグインも出す。材料を付けられないので、届いた選択肢の説明・見本と直前の本文を全部出す。`ndf ask` の質問とは分ける | — | — | `docs/nd-factory/detail/local-conversation.md` |
| ndf設定 | — | NDF の設定を、設定のスコープごとに読み、追加・編集・削除するページ。リポジトリの値だけは Pull Request で変える。設定の 4 つ目の区分。nd-factory 自体の設定（アカウント・所有PC・チーム）とは別のもの | — | — | `docs/nd-factory/detail/ndf-settings.md` |
| 設定のスコープ | — | NDF の設定の値を置く段で、効く範囲が決まる。ndf設定で変えられるのは、ユーザー・所有PC・リポジトリの 3 つ。コンテナのスコープは NDF が廃止し、ndf設定でも選べない。優先順位は NDF が決める | — | — | `docs/nd-factory/detail/ndf-settings.md` |
| 見る場所 | — | ndf設定で、効いている値を見る所有PC とリポジトリの組。「設定のスコープ」を先に選び、そのスコープに要るものだけを選ぶ。ユーザーでは選ばず、所有PC では所有PC だけを選んで「PC だけ」を読み、リポジトリではリポジトリと所有PC を選ぶ。値を読むコンテナはフロントが裏で決め、利用者には選ばせない | — | — | `docs/nd-factory/detail/ndf-settings.md` |
| 裏の作業の行 | — | Claude Code が会話ログに書く、裏で動かしたコマンド・サブエージェントの終わりと、見張りの途中経過の行。会話では人の発言にせず 1 行で出し、フロントの文言では「バックグラウンドの作業」と呼ぶ。利用者へ届ける「通知」とは別のもの | — | — | `docs/nd-factory/detail/local-conversation.md` |
| 検証用の PC | — | 検証用の利用者だけに登録し、ほかの仕事と Docker を共有しない、確認専用の PC（Linux と macOS） | — | — | `docs/nd-factory/verification-machines.md` |
| 書く前の差分 | — | AI がコミットし、まだ GitHub に書いていない文書の変更。テーマの相談では人が読んで push を指示したコミットだけを、ミッションのセッションでは届いたときに Pull Request で ndf-home に書く | — | — | `docs/nd-factory/detail/work-repository.md` |
| オーガナイザーの目録 | — | オーガナイザーが使うコマンドと使う時機・打たない場面の表。NDF の Skill が持ち、セッションの始めに hook が会話へ入れる。nd-factory のセッションにだけある手段は `.ndf/settings.json` の `organizer.commands` で足す | — | — | `docs/operations/develop-with-nd-factory.md` |
| ミッションのセッション | — | 「新しいセッション」でプロジェクトの欄の「ミッションモード（リポジトリ外の作業）」を選んで始めるセッション。メインのリポジトリは ndf-home に決まり、サブのリポジトリとブランチを選ばない。1 人がいくつでも持て、セッションごとに main から起こしたブランチ mission/<セッションの ID> で進め、区切りのコミットは nd-factory が Pull Request でマージする | — | — | `docs/nd-factory/mission-work.md` |
| 設定の案 | — | ミッションのセッションの AI が書く、nd-factory の設定の変更の下書き。nd ランタイムが API へ送り、本人がフロントで読んで確定した項目だけが変わる。元に戻せて、秘密・見える人・費用・権限に関わらない変更だけは確定なしで変え、「元に戻す」を出す。PC から転送の転送の案もこの種類の 1 つにする（できているのは確定と「元に戻す」の API で、案を書く経路とフロントのカードはこれから作る） | — | — | `docs/nd-factory/detail/api.md` |
| GitHub の仲立ち | — | ミッションのセッションのコンテナの git と gh の要求を受け、PC の gh のログインで GitHub を呼ぶ nd ランタイムの機能。コンテナに GitHub のログインを置かず、書き込み先の許可と公開の範囲の規則で通すかを決める | — | — | `docs/nd-factory/mission-work.md` |
| 書き込み先の許可 | — | ミッションのセッションが ndf-home の外の private のリポジトリに書いてよいと、本人がフロントで決める操作。そのセッションの間だけ効き、会話の文や読んだファイルからは起きない | — | — | `docs/nd-factory/mission-work.md` |
| 音声入力 | — | 会話の入力欄のマイクのボタンで話し、ブラウザーの音声認識が返した文字を欄へ入れること。自動では送らず、人が読んで直してから送る。nd-factory は音声を受け取らず残さない（#1605） | — | — | `docs/nd-factory/voice-input.md` |
| PC を休ませる | — | 所有PC の操作の 1 つ。新しい着手を断り、全セッションを止める前の支度をしてから止め、nd-factory のコンテナをすべて止める。常駐は残り、「戻す」で休ませる前に動いていたセッションだけが再開する。フロントの状態は「休止中」と出す。コンテナを止めない待機モードとは別のもの（#1721） | — | — | `docs/nd-factory/pc-stop.md` |
| nd-factory を終了する | — | 所有PC の操作の 1 つ。PC を休ませるのと同じに止めた後、常駐サービスも止め、OS の起動で起きないようにする。フロントからは戻せず、PC で `nd-runtime start` を打って戻す（#1721） | — | — | `docs/nd-factory/pc-stop.md` |
| PC を切り離す | — | 所有PC の操作の 1 つ。止めた後、未コミット・未 push の変更の扱いを利用者がリポジトリごとに選んでから、登録の解除と、その PC の nd-factory のコンテナ・ボリューム・イメージ・認証情報・端末キー・予備タンク・常駐の削除までを 1 つの流れで行う。無くした PC はフロントだけで切り離せる（#1721） | — | — | `docs/nd-factory/pc-stop.md` |
| 止めた印 | — | PC を休ませる・終了する・切り離すの操作で、nd ランタイムが PC の状態ディレクトリに書く記録。種類・世代・止めた時刻・止めたセッションを持ち、正本は PC にある。印がある間は、どの入口からもセッションを始めない（#1721） | — | — | `docs/nd-factory/pc-stop.md` |
| ストレージの段階 | — | 手元のマシンの PC 本体の空きから nd ランタイムが決める、平常・注意・抑制・停止の 4 つの段階。注意で片付けを早め、抑制で同時実行の上限を下げ、停止で新しいセッションと新しい Issue の着手を止める（#1715・#1761） | — | — | `docs/nd-factory/disk-space.md` |
| 推移の記録 | — | nd ランタイムが状態のディレクトリの storage/ に残す、PC 本体の空き・内訳・ストレージの段階の変わり目と、片付けの判断（増えた原因・消したもの・残したものと理由）の追記だけの記録。日ごとの JSON Lines で、30 日で消す。満杯の後でも、直前に何が増えたかを追うために使う（#1715・#1764） | — | — | `docs/nd-factory/disk-space.md` |
| 予備タンク | — | 手元のマシンの PC 本体に平常時に作っておく、実体のある決まった大きさのファイル。満杯で Docker が止まったときだけ消し、Docker を起こす空きにする。無い間は、片付けの役のほかの nd-factory のコンテナを動かさない。PC を休ませる間と nd-factory を終了する間は残し、PC を切り離すときに消す（#1715・#1721） | — | — | `docs/nd-factory/disk-space.md` |
| 通常のコンテナ | — | 予備タンクが無い間に動かさない、nd-factory のコンテナ。セッションのコンテナ・Docker のサイドカー・会話の収集のコンテナ・ログインの待ちのコンテナなど、片付けの役のほかのすべて。nd ランタイムがコンテナを起こす入口は、すべてこの判定を通る（作った。#1715） | — | — | `docs/nd-factory/disk-space.md` |
| 片付けの判断のコンテナ | — | ストレージの段階が注意以上で、動いているセッションに任せられない片付けの候補があるときだけ nd ランタイムが起こし、AI に消すかを選ばせるコンテナ。AI にはツールも Docker のソケットも渡さず、決めた操作から選んだ答えを受けて nd ランタイムが検査してから実行する（#1715・#1764） | — | — | `docs/nd-factory/disk-space.md` |
| nd ランタイムの本体 | — | nd ランタイムのうち、手元のマシンの PC 本体に常駐として残す部分。同梱の Node.js で動き、端末キーの署名・サービスとの通信・PC 本体の空きの計測・Docker を起こすこと・Docker の決めた操作の実行・nd ランタイムのコンテナの起動と更新を受け持つ。PC の Node.js は使わない（#1718・#1765） | — | — | `docs/nd-factory/runtime-split.md` |
| 同梱の Node.js | — | nd ランタイムが動くための、決まった版の公式の Node.js。束ねるときに版と OS ごとの SHA-256 を配布物に書き込み、手元のマシンの状態ディレクトリの node/<版>/ に置く。常駐サービスは node/current を通して指し、PC の Node.js は使わない | — | — | `docs/nd-factory/runtime-split.md` |
| 登録のスクリプト | — | フロントの登録のコマンドが取って SHA-256 を照合し、sh で動かす nd-setup.sh。同梱の Node.js と nd ランタイムの配布物を取って照合し、その Node.js で setup を起こすので、PC に Node.js が無くても登録できる | — | — | `docs/nd-factory/runtime-split.md` |
| nd ランタイムのコンテナ | — | nd ランタイムのうち、PC 本体でなくてもできる会話の収集・セッションの組み立て・ディスクの片付けなどを受け持つ、手元のマシンの Docker の中のコンテナ。ネットワークを持たず、nd ランタイムの本体とだけ標準入出力でやりとりする。Docker のソケットと端末キーを持たず、収集コンテナに代わる。動かない間は、本体が収集コンテナへ戻す（会話の収集を作った。#1765） | — | — | `docs/nd-factory/runtime-split.md` |
| Docker の決めた操作 | — | nd ランタイムのコンテナが nd ランタイムの本体に頼める、Docker の操作の名前と型の決まった引数の一覧。本体のコードだけが持ち、本体が引数から docker の引数を組んで行う。コンテナからもサービスの応答からも増やせない（最初の一覧を作った。#1765） | — | — | `docs/nd-factory/runtime-split.md` |
| ストレージの通知 | — | 所有PC のストレージの段階が注意以上になった・予備タンクが無い・注意以上のまま連絡が途絶えたことを、フロントの帯・Web Push・Slack・PC の OS の通知で持ち主へ届けるもの。注意は 1 回、抑制は 3 時間ごと、停止と予備タンクが無いは 30 分ごとに、確認されるまで繰り返す（作った。#1763） | — | — | `docs/nd-factory/disk-space.md` |
| 一時停止 | — | 動いているセッションのコンテナと Docker のサイドカーを docker pause で凍らせる操作（英語は Pause）。止める前の支度をせず、会話とプロセスはその場で止まったまま残り、メモリは空かない。「再開」で凍った所から続く。フロントの状態は「一時停止中」と出す。区切って止める停止・会話を送らないだけの送信の一時停止とは別のもの（設計の承認を待つ。#1847） | — | — | `docs/nd-factory/session-pause.md` |
| 取り決めの版 | — | nd ランタイムの本体と nd ランタイムのコンテナの通り道の形を表す整数。Docker の決めた操作を足すか形を変えたら 1 つ上げ、本体は今と 1 つ前の版を受ける。合わなければ本体を先に更新する | — | — | `docs/nd-factory/runtime-split.md` |
| 止まる理由 | — | 手元のマシンの nd ランタイムが、連絡が途絶える前にハートビートで送る理由。利用者が止めた（user_stopped）・スリープ（sleep）・シャットダウン（shutdown）の 3 つで、送ったマシンには連絡の途絶えの通知を出さない（作った。#1763） | — | — | `docs/nd-factory/disk-space.md` |
| 送信の一時停止 | — | PC で nd-runtime pause を打ち、その PC の会話をサーバーへ送るのを止めること。セッションは動き続ける。nd-runtime resume で送り始める。セッションを凍らせる一時停止とは別のもの | — | — | `docs/nd-factory/session-pause.md` |
| 連絡の途絶え | — | ストレージの通知が注意以上の手元のマシンから、止まる理由が届かないまま 15 分ハートビートが届かないこと。サーバーは原因を言い切らずに 1 回通知し、つながり直した後に、届いた推移の記録から理由（ストレージ不足・スリープ・通信の切断）を直す（作った。#1763） | — | — | `docs/nd-factory/disk-space.md` |
