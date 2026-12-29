# 伏せる・断る・減らす・前提を置く所の一覧（#3542）

[設計書](design.md)の付録で、nd ランタイムと、nd ランタイムが使う API の経路を洗い出した表である。2,411 行・1,647 か所・355 ファイルを 61 組に分け、組ごとに今の動きと、残す・緩める・無くす・知らせを足すの分けを書いた。コミット `ebba077e83` の時点の数で、直しが入れば変わる。

## 読み方

- 「所」は、語の種類・ファイル・関数の組 1 つである。同じ関数に同じ種類の語が何行あっても、1 か所と数える
- 関数の名前は、その行から上へ見て最も近い宣言の名前である。関数の前に書いたコメントは、1 つ前の宣言の名前になる。宣言が無ければ「先頭」とした
- 所の動き・理由・影響・分けは、その所の組（`D13` など）の行に書いた。組の中で扱いが違うものは、別の組に分けた
- 断る所は、行に理由のコードがあればコードで、無ければ関数で組を決めた。このため、1 つの関数が 2 つの組に出ることがある
- **語で見つからない止め方は、この表に無い。** 何も言わずに `return` する所などである。読んで見つけたものは、設計書の[今の姿](design.md#今の姿)に書いた

## 数え直し方

基準のコミットで、次の語ごとに `git grep -nE '<語>' ebba077e83 -- <範囲>` を打ち、行の数を数える。`apps/nd-runtime/session/session.sh` は `parts/` から作る生成物で、数が二重になるので外した。

| 種類 | 行 | 所 |
| --- | --- | --- |
| 伏せる | 138 | 107 |
| 断る | 1,148 | 638 |
| 形 | 238 | 199 |
| 減らす | 235 | 185 |
| 前提 | 193 | 156 |
| 飲む | 459 | 362 |
| 計 | 2,411 | 1,647 |

範囲:

- `apps/nd-runtime/src`
- `apps/nd-runtime/session/parts`
- `apps/nd-runtime/session/project.Dockerfile`
- `apps/api/src/modules/machines`
- `apps/api/src/modules/local`
- `apps/api/src/modules/decisions`
- `apps/api/src/entries/machine-socket-fn.ts`
- `packages/core/src/redact.ts`

語（1 行目から、上の表の順）:

```text
redact\(|secretShapeIn\(|isSecretKey\(|伏せ|\[redacted\]
"(refused|rejected|closed|not_found|version_mismatch|state_mismatch|expired|denied|forbidden|discard|discarded|cancell?ed|skipped|unregistered|unsupported|unknown|item_invalid|not_applied|not_delivered|unconfirmed|failed|gone|ended|unavailable|invalid|ignored|dropped)"|(problem|refuse|refused|failed|failedWith|itemFailureOf|fail)\((4[0-9]{2}, )?"[a-z_]+"|reason: "[a-z_]+"|new (SessionFailure|RpcRefusal|LoginFailure|CarryRefused|Refused)\(|"[a-z_]*(_full|_limit|too_many[a-z_]*)"
safeParse\(|readTolerant\(
\.slice\(0, |\.slice\(-|truncat|\.toSpliced\(
前提|同じマシン|同じ PC|(マシン|PC|コンテナ|セッション)に 1 つ|1 つだけ|1 台|主リポジトリ|サブリポジトリ
catch\(\(\) => (undefined|null|\[\]|false|\{\})|catch \{
```

## 分けの集計

| 分け | 組 | 所 |
| --- | --- | --- |
| 残す | 39 | 1,440 |
| 知らせを足す | 11 | 151 |
| 緩める | 8 | 109 |
| 無くす | 3 | 24 |

1 か所が 2 つの組に分かれることがあるので、所の合計は 1,724 になる。

## 組ごとの扱い

### 伏せる

| 組 | 所 | 今の動き | その理由 | 人や AI への影響 | 分け | 分けの理由 |
| --- | --- | --- | --- | --- | --- | --- |
| **H1** 秘密の形に当たる文を丸ごと伏せる | 41 | 決めた 11 種の形のどれかに当たると、1 つの文（呼ぶ所により 1 行）の全体を `[redacted]` に替える | 当たった所だけを替えると、私有鍵の本体のように形の外へ続く値が残る | 1 か所当たっただけで、承認の材料や失敗の理由の全体が読めない | 緩める | 値の所だけを替え、続く形だけ終わりまで伏せる（決定 4。#3491 が直す） |
| **H2** 項目の名前から秘密とみなして伏せる（人と AI が読む資料） | 17 | 名前に `token`・`secret`・`password` などを含む項目の値を、中身を見ずに伏せる | 値の形が決まっていない秘密の取りこぼしを防ぐ | `token_count` のような秘密でない値も読めず、判断できない | 無くす | 値で見分けると決めた（決まり 1、決めること 3） |
| **H3** 内部の動作の記録を伏せる | 3 | 記録に書く前に、名前と形の両方で伏せる | 記録は広く残り、後から直せない | 人が開発で読む資料ではないので、仕事は止まらない | 残す | 決めること 3 の案のとおり、内部の記録に限って残す |
| **H4** 登録したシークレットの値を伏せる | 8 | セッションに渡した値（8 文字以上）と、複数行の値の各行を伏せる | 値そのものなので、出せば漏れる | 秘密でない値（地域の名前など）を登録すると、普通の文も伏せられる | 残す | 決まり 1 の本体。秘密でない登録値の除き方は #3491 が決める |
| **H5** 伏せる値が分からないとき、文を出さない | 28 | 値の一覧を受け取れないと、コマンドの出力や端末の表示を空か失敗にする | 伏せられない文を出すと、登録した値が漏れる | 理由の無い空欄になり、出力が無いのか読めないのかが分からない | 知らせを足す | 出さない守りは残し、「伏せる値を確かめられないので出していない」と次にすることを出す |
| **H6** 外へ書く文・共有する文書・PC の名前に秘密の形があれば止める | 4 | 公開の Issue の本文と共有文書は理由を返して止め、PC の名前は知らせの文から省く | 外へ出た秘密は取り消せない | 書いた側に、どの形に当たったかが返る | 残す | 取り返しがつかない（R3）。名前からは推し量っていない |
| **H7** 診断の記録から PC を特定する文字列を伏せる | 3 | ホームの場所・PC の名前などを伏せて、チームの人や AI に見せる | ほかの人に PC の持ち主の情報を見せない | 原因を調べるのに要る値は残る | 残す | 見せてはいけない相手に見える（R2） |
| **H8** 伏せないことを書いた説明 | 3 | URL と Redmine の場所を伏せないと書いたコメントと、要約値の計算の説明 | 前の伏せすぎの直し | 無い | 残す | 伏せていない。決まり 1 に合う |

### 断る・閉じる

| 組 | 所 | 今の動き | その理由 | 人や AI への影響 | 分け | 分けの理由 |
| --- | --- | --- | --- | --- | --- | --- |
| **D1** 本人・本人の PC・許した相手でなければ断る | 15 | 署名・鍵・持ち主・PC の登録の状態を照らし、合わなければ断る | なりすましを防ぐ | 本人でなければ使えない | 残す | 本人でない（R1） |
| **D2** 見る権限の無いものを「無い」と返す | 45 | 権限の無い相手にも、本当に無いときと同じ `not_found` を返す | 存在も見せない | 権限の無い人に、理由が分からない。それが目的である | 残す | 見せてはいけない相手に見える（R2） |
| **D3** 要求の形が読めなければ断る | 70 | 項目の欠け・型の違い・中身の食い違いを `body_invalid`・`item_invalid` で断る | 読めない要求を書くと、行が壊れる | 人は入力の誤りとして直せる。nd ランタイムの要求では D11 で消える | 残す | データが壊れる（R4）。nd ランタイム側の知らせは D11 で足す |
| **D4** 終わったもの・読んだ後に変わったものへの操作を断る | 61 | 閉じたターミナル・答えた後の問い・ほかの人が先に変えた設定への書き込みを、理由を返して断る | 後の書き込みが、先の変更を消す | 読み直せば、続けられる | 残す | データが壊れる（R4）。理由は今も返る |
| **D5** 取り消せない操作の条件が合わなければ断る | 44 | 渡した後の取り消し・切り離し・容量の片付け・別の PC への移動・承認の回答で、読んだものと今のものが違えば断る | 消したデータと、渡した承認は戻せない | 読み直して、もう一度押す | 残す | 取り返しがつかない（R3） |
| **D6** 版が古い・この機能を持たないと断る | 26 | 相手の PC の版に機能が無いと `runtime_outdated` などで断る | 前の版は、新しい指示を読めない | 直し方（更新）は文言にあるが、押した操作は更新の後に自分でやり直す | 緩める | 断る理由の一覧に無い。前の版でできる形があれば通し、無ければ「更新して続ける」を添えて待たせる |
| **D7** 相手が今動いていないと断る | 18 | PC がつながっていない・止まっている・準備中・設定をまだ読んでいないとき、押した操作を断る | 今は届けられない | 理由は出るが、つながった後にもう一度押す必要がある | 緩める | 待てば通る。押した内容を残し、できるようになったら押せる形にする（決定 3 の（ロ）） |
| **D8** セッションの間の知らせを、組み合わせで断る | 4 | ミッションでない・相手が動いていない・同じセッション・名前の違い・オーガナイザーがいない、で断る | 届ける先を取り違えない | 送った AI に理由は返るが、相手が戻っても届かない | 緩める | 相手が今いないだけなら待たせて届ける。名前の違い（取り違え）と、見えない相手は今のまま断る |
| **D9** 待っても通らない上限で断る | 20 | PC の台数・セッションの数・端末の数・シークレットの数と大きさ・メモリの合計・空き容量の不足で断る | 費用とマシンの容量を守る | 理由は出るが、何をどれだけ減らせば通るかまでは、出ない所がある | 知らせを足す | 費用と容量の上限（R5）。今の値・上限・減らし方をそろえて出す |
| **D10** 待てば通る上限で待たせる | 7 | 短い時間の要求の数と保存の量の上限で、待つ秒数を返す。計画に足す頼みが 20 件たまると断る | 費用を守る | nd ランタイムは送り直すので、失わない。計画に足す頼みだけは、人が押し直す | 残す | 待たせる形になっている。頼みの上限は、済んだら押せる形（ロ）にそろえる |
| **D11** サーバーが断った要求を「済んだ」に片付ける | 15 | 4xx の応答を成功と同じに扱い、送り直さず、送る中身を捨てる。残るのは記録の `send_failed` だけ | 同じ中身を送っても、また断られる | 承認・質問・結果が、だれにも知らされずに消える | 知らせを足す | 送り直さないのは正しい。出した側とフロントに、断られたことを 1 回出す |
| **D12** 終わった依頼へ遅れて届いた結果を受けない | 19 | 待ちが済んだか、別の PC に移ったものの結果に `closed` を返す | 終わった結果を上書きしない | 無い。結果はもう決まっている | 残す | データが壊れる（R4） |
| **D13** 一覧に載らなくなった承認待ちを取り消す | 4 | nd ランタイムが送った一覧に無い承認を `canceled` にする。同じ PR・同じ区分の新しい依頼が来ても、前の依頼を取り消す | 答えを待っていない承認を、残さない | 読めなかっただけの承認や、別のセッションがまだ待つ承認も消える | 緩める | 「分からない」を「終わった」と読んでいる（決まり 2、決めること 2） |
| **D14** 登録の無いリポジトリの承認を `closed` で返す | 1 | 登録していないリポジトリか、コンテナの行が無いとき、理由を付けずに `closed` を返す | 所有するプロジェクトが決まらない | 「もう回答が済んだ」と同じに見え、待ち続ける | 無くす | 未登録は、断る理由でない。#3493 が直す |
| **D15** 送った文・回答が端末に渡らない | 11 | 書きかけの文がある・問いが閉じた・会話が閉じて 5 分たつと、渡さずに失敗にする | 書きかけの文に混ぜない。違う問いに答えない | フロントに失敗と出る。書きかけの文は待たない。問いの失敗には理由が無い | 知らせを足す | 書きかけは、消えるまで待たせる。閉じた問いは理由を足す。文は #3477 が直す |
| **D16** nd ランタイムの仕事が失敗した結果を返す | 87 | Docker・認証・移動・更新などの失敗を、理由のコードを付けて行とフロントに出す | 人が直せるように伝える | 理由と次にすることが出る | 残す | 断っているのでなく、起きた失敗を伝えている |
| **D17** 判断をしない所 | 102 | 型の名前・状態の表示・読み取った結果を分ける値で、断ったり消したりしない | 語が一致しただけ | 無い | 残す | 止める動きが無い |
| **D18** トグルが Off の機能を「無い」と返す | 7 | Off の機能の要求に `not_found` か `feature_disabled` を返す | 未公開の機能を出さない | 使えない機能は、フロントにも出ない | 残す | 機能が無いことと同じで、断る理由の数に入れない |
| **D19** 接続と後始末の失敗を記録する | 56 | 接続の切断・通知・閲覧の印などの失敗を記録に残し、本体の処理を続ける | 付け足しの処理で、本体を止めない | 本体は進む | 残す | 止めずに通している |
| **D20** GitHub への書き込みの頼みを受けない | 1 | 同じ頼みがある・開いた頼みが 20 件ある・公開の範囲と文が合わないとき、頼みの行を作らない | 二重の書き込みを防ぐ | 頼んだ側に、作らなかった理由が返らない | 知らせを足す | 理由を返す。20 件は待たせる。今の nd ランタイムに、この頼みを送る所は無い |
| **D21** オーガナイザーの判断を断る | 11 | 人が決める区分に答えた・終わった・資料が足りない・言葉が利用者の言語と違うとき、理由を付けて断る | 承認を確定できるのは人だけ | オーガナイザーに理由が返り、直して出し直せる | 残す | 本人でない（R1）と、データが壊れる（R4）。理由は返っている |
| **D22** エディターとターミナルの範囲の外を断る | 15 | 作業場所の外・`.git` の中・大きすぎるファイル・文字でないファイルを断る | 外のファイルを見せない・壊さない | 理由のコードがフロントに出る | 残す | R2 と R4 に当たる |
| **D23** 設定・シークレットの移し・計画の並びの 1 件ごとの結果 | 48 | 受けられない 1 件だけに理由を付け、ほかは通す | 1 件の誤りで、全体を止めない | どの 1 件が、なぜかが分かる | 残す | 決まり 3 と 4 に合う見本である |
| **D24** シークレットとクラウドの token を渡さない | 4 | 渡す条件（動いているセッション・選んだ値）に合わなければ、値を渡さない | 値を違う相手へ渡さない | セッションの問題として理由が出る | 残す | 本人でない（R1）と R2 |
| **D25** 実際のコンテナの状態に行を合わせる | 2 | Docker で見えた状態に、セッションの行を合わせる | 行と実物をそろえる | 無い | 残す | 見えたときだけ変える。分からないときは変えない |
| **D26** 登録の無いリポジトリの引継ぎ文書を捨てる | 1 | プロジェクトに無いリポジトリの文書の写しを、黙って捨てる | 置く先のプロジェクトが決まらない | 引継ぎ文書が一覧に出ず、理由も分からない | 知らせを足す | 捨てた数と、登録の案内を、出した側とフロントに出す |
| **D27** 会話の記録を読む範囲 | 8 | 範囲の外・大きすぎる・形の違う記録を読まない。理由を記録に残す | ほかの会話を送らない | 会話が 1 つ出ないことがある。大きすぎるときはフロントに出る | 残す | 範囲の外を送らない守り（R2）である |
| **D28** 承認を読めなかったコンテナに理由を付ける | 2 | 読めなければ「版を知らない」か「失敗」を付けて、一覧から外す | 「無い」と読ませない | サーバーは前の依頼を保つ | 残す | 決まり 2 に合う見本である |
| **D29** 条件が満たされるまで断る | 11 | プロジェクトに無いリポジトリ・GitHub の未接続・非公開でない仕事のリポジトリ・話しかけ先の無いサブエージェント、で断る | 権限の無いリポジトリへ書かない | 理由は出る。登録や接続の後に、もう一度押す | 知らせを足す | 中身を外へ出さない守り（R2）は残し、登録や接続へ進む一手をそろえて出す |

### 形に合わないものを扱う

| 組 | 所 | 今の動き | その理由 | 人や AI への影響 | 分け | 分けの理由 |
| --- | --- | --- | --- | --- | --- | --- |
| **S1** 要求の形を確かめる入口 | 58 | 届いた要求の形を確かめ、合わなければ断る組（D3・D10）へ渡す | 壊れた行を書かない | D3 と同じ | 残す | 読む入口で、捨てていない |
| **S2** 形に合わない 1 件を除いて続ける | 19 | `ndf` の出力のうち、知らない形の承認・質問・キューの行・受け入れの確認を除く | 1 件の誤りで、全部を止めない | 除いた承認が「無い」と読まれ、取り消される。数も出ない所がある | 知らせを足す | 除いたら「読めない 1 件」として数え、その一覧を「全部読めた」と扱わない |
| **S3** サーバーの応答の形を確かめる | 13 | 形に合わなければ、送り直しに回す | 途中で切れた応答を信じない | 無い。送り直す | 残す | 「分からない」を失敗として扱い、消さない |
| **S4** PC に残した状態のファイルを読む | 26 | 壊れていれば、null か初めの値で始める | 壊れたファイルで、起動を止めない | 作り直せる値だけである | 残す | 人の依頼は、このファイルだけに置いていない |
| **S5** 読めなければ null と空を分ける読み取り | 67 | 読めないと null か理由を返し、呼ぶ側が前の値を保つ | 「分からない」を伝える | フロントに「読めない」と出る所がある | 残す | 決まり 2 に合う |
| **S6** 計画の承認を読む | 1 | 出力の形が違えば null。1 件の形が違えば、その件を黙って除く | 1 件の誤りで、全部を止めない | 除いた承認が取り消される | 知らせを足す | S2 と同じ。壊れた JSON とコマンドの不在も「待ちは無い」と読んでいる（決定 2） |
| **S7** コマンドの引数と入力を確かめる | 15 | 合わなければ、使い方を標準エラーに出して終わる | 誤った依頼を送らない | 打った AI に、その場で返る | 残す | データが壊れる（R4）。理由が返る |

### 減らす

| 組 | 所 | 今の動き | その理由 | 人や AI への影響 | 分け | 分けの理由 |
| --- | --- | --- | --- | --- | --- | --- |
| **T1** 文字列や一覧の一部を取り出す | 63 | 番号・日付・名前・並びの組み替えのために、一部を取り出す | 計算の途中 | 無い | 残す | 減らしていない |
| **T2** 1 回に送る数で区切る | 32 | 上限までを送り、残りは次の回に送る | 1 回の要求を小さく保つ | 少し遅れるだけで、全部届く | 残す | 待たせる形になっている |
| **T3** 長い文と資料を切り、切ったと示す | 25 | 上限で切り、切った項目の名前・数・理由を添える | 行の大きさの上限がある | 切れたことが分かる | 残す | 減らしたと伝えている |
| **T4** 一覧を上限で切る | 40 | 置き場・キュー・候補・プラグインなどの一覧を、上限の数で切る。残りの数を出さない所がある | 行と応答の大きさの上限がある | 上限を超えた分が、無いように見える | 知らせを足す | 切ったときは、残りの数と全部を見る方法を出す |
| **T5** 切った一覧が「消えた」と読まれる | 4 | 置き場は 32、承認待ちは 50 で切って送り、サーバーは一覧に無いものを、消えた・待ちが解けたと読む | 1 回の要求の大きさの上限がある | 51 件目からの承認が取り消され、33 個目からの置き場が消えた扱いになる | 緩める | 切った一覧に「全部ではない」の印を付け、消さない（決定 2） |
| **T6** 古い記録から順に外す | 21 | 端末の出力の末尾・片付けた印・世代の控えを、決めた数だけ残す | 行の大きさの上限がある | 古い記録だけが無くなる | 残す | 答えを待つものは含まない |

### 前提を置く

| 組 | 所 | 今の動き | その理由 | 人や AI への影響 | 分け | 分けの理由 |
| --- | --- | --- | --- | --- | --- | --- |
| **A1** 計画は PC に 1 つで、どのセッションも同じ計画を読む | 6 | サブリポジトリの承認を、主に持つ別のコンテナか、最初に読んだコンテナだけに出させる | 同じ依頼を 2 つ出さない | 計画がセッションごとに別なので、任された側に無い承認が消える | 無くす | #3539 が直す。もとの設計の 2 か所の文も、同じ PR で直す |
| **A2** 主リポジトリとサブリポジトリを分けて扱う | 109 | 主を先に読み、サブはプロジェクトの設定の写しから引く | 番号だけでは、どのリポジトリか決まらない | 無い | 残す | リポジトリの名前で引いており、PC に 1 つとは置いていない |
| **A3** 1 台の PC の行を 1 つずつ確定する | 16 | 同じ PC の要求を、行の版で順に確定する。1 台ごとに読むことの説明 | 並んだ書き込みで上書きしない | 無い | 残す | PC の行は本当に 1 つである |
| **A4** 1 つに決まるものを引く順 | 2 | 照らす順と、PC を 1 台選んで渡すことの説明 | 決まった順に理由を返す | 無い | 残す | 選べないときは断らず、別の道がある |
| **A5** 1 つだけ選ぶ・同じ PC で動くことの説明 | 19 | 順番待ちを 1 つずつ配る・待つ仕組みを 1 つだけ残す・開く URL の説明 | 二重に動かさない | 無い | 残す | 事実の説明で、ほかのセッションの有無を決めていない |
| **A6** サブリポジトリを取得・計画へ加えられないとき | 4 | 取得の失敗と巡回の値の不足を標準エラーに出して、次へ進む | 1 つの失敗で、セッションを止めない | 計画に無い理由が、会話とフロントに出るとは限らない | 知らせを足す | 理由をセッションの問題として出す |

### 失敗を飲む

| 組 | 所 | 今の動き | その理由 | 人や AI への影響 | 分け | 分けの理由 |
| --- | --- | --- | --- | --- | --- | --- |
| **C1** 後始末と、答えの無い Docker の失敗を飲む | 113 | 消す・閉じるときの失敗を無視し、答えが無ければ null のまま次の回に回す | 後始末で、本体を止めない | 無い | 残す | 次の回にやり直す。「無い」とは決めない |
| **C2** 確かめられないことを null にする | 19 | GitHub・Docker・リポジトリに聞けなければ null を返す | 「分からない」を伝える | 前の値が残る | 残す | 決まり 2 に合う。例外は、サブの場所を null のまま項目ごと除く 1 か所で、直すのは組 S2・S6 の Issue |
| **C3** フォルダーを読めないと空の一覧にする | 6 | 一覧の失敗を `[]` にし、無いのと同じに扱う | フォルダーが無いことが、よくある | 読めないだけで、サーバーが引継ぎ文書の写しを消す。移すコピーから記録が漏れる | 緩める | 無い（`ENOENT`）と読めないを分け、読めないときは前のものを残す |
| **C4** 読めなければ null か偽にして続ける | 218 | ファイル・コマンド・JSON を読めないとき、null か偽を返す | 起動と見回りを止めない | 次の回に読み直す | 残す | 人の依頼を消す判断に使っていない |
| **C5** 見張りの数え上げに失敗したら「無い」と返す | 6 | 渡す入力や頼みがあるかを読めないと、偽を返す | 数え上げの失敗で、ハートビートを止めない | 次のハートビートまで、渡すのが遅れる。消えはしない | 緩める | 「分からない」を「無い」と読んでいる。読めないときは真を返し、読みに行かせる |

## 所の一覧

ファイルごとに、組と、その組に入る関数を並べた。`関数×3` は、その関数に 3 行あることを表す。

### nd ランタイム

`apps/nd-runtime/src/` からの場所。

| ファイル | 組と関数 |
| --- | --- |
| `acceptance-tests.ts` | **H1** 先頭<br>**S2** `testOf`、`acceptanceListsOf`<br>**T3** `testOf`×4<br>**T4** `listOf`、`acceptanceListsOf` |
| `approval-answers.ts` | **D5** `failed`、`createAnswerRunner`×6<br>**T1** `createAnswerRunner` |
| `approval-evidence.ts` | **S5** `evidenceOf` |
| `approval-triages.ts` | **D21** `resultFile`×2、`outcomeLine`、`outcomeOf`×4<br>**S2** `relayRequestsOf`<br>**S7** `relayOf`、`triageOf`<br>**T1** `readRelay`×2<br>**T2** `createRelayQueue`<br>**C4** `triageOf`、`readRelay`、`relayRequestsOf`、`writeRelayFile`、`retractAsk` |
| `approvals-preview.ts` | **H1** `approvalLines`×2<br>**C2** `askersHere` |
| `approvals.ts` | **H2** `approvalOf`×2<br>**H8** 先頭<br>**D17** `toldShapes`×2、`designShape`、`approvalOf`<br>**S2** `approvalOf`×5、`releaseOf`、`supervisorApprovalOf`×2、`releaseCommitOf`、`releasePullOf`<br>**S5** `digestOf`<br>**T3** `cut`、`toldShapes`、`designShape`×2、`approvalOf`×12、`releaseCommitOf` |
| `browser-approval.ts` | **S2** `browserApprovalOf`<br>**C4** `readBrowserApproval` |
| `browser-cdp.ts` | **D23** `createCdpClient`<br>**C1** `createCdpClient`×5 |
| `browser-links.ts` | **D19** `createBrowserLinks`×2<br>**C1** `createBrowserLinks` |
| `browser-port.ts` | **D23** `browserPortCommand`<br>**S1** `lineOf`、`browserPortCommand`<br>**A5** `browserPortCommand`<br>**C4** `lineOf` |
| `build-cache.ts` | **S4** `parseBuild`<br>**C4** `parseBuild` |
| `bundled-node.ts` | **D16** `NodeInstallResult`、`installBundledNode`×3<br>**C4** `hasBundledNode`、`currentNodeVersion`、`installBundledNode`、`switchBundledNode` |
| `client.ts` | **D11** `SendResult`×2、`verified`×2、`outdated`、`settled`×2、`unauthorized`×2、`sendSigned`×3<br>**S3** `outdated`、`settled`、`commitSuccess`<br>**C4** `readOutdated`、`parseJson` |
| `collect.ts` | **D17** `readTalkOnce`、`readTalk`、`joinResponses`<br>**D19** `CollectFailure`、`failureOf`<br>**S5** `dropUnfit`×2、`parseCollected`×2、`containerDirs`、`collectReads`<br>**T1** `bundleTarget`、`readContainerJson`<br>**C3** `linkedProjectsRoots`<br>**C4** `inspectCollector`、`execCollector`、`dockerContainerStates`、`containerProcesses`、`sweepOnce`、`answerOnce`、`messageOnce`、`cancelOnce`、`imageOnce`、`containerProjectsRoots`×2、`realDirectory`×2、`readRelayFile`×2、`readContainerJson`×2、`collectContainer`、`collectReads`、`collectResponseOf`×4、`readRequest`、`sweepContainers` |
| `command.ts` | **C4** `createCommandRunner` |
| `concurrency.ts` | **D19** `applyLimit`×3<br>**T1** `allot`<br>**A5** 先頭、`Allotment`<br>**C4** `readDockerMemory`、`applyLimit` |
| `consultation-diffs.ts` | **S5** `diffOf`<br>**T3** `diffOf`<br>**C4** `diffOf` |
| `container-main.ts` | **D19** `paramsOf`、`containerMain`<br>**S1** `paramsOf`<br>**C4** `containerMain` |
| `container-state.ts` | **C4** `openContainerState` |
| `context-extensions.ts` | **D17** `SETTLED`<br>**T1** `watchExtension`<br>**C4** `extensionOf`、`watchExtension`、`giveAnswer` |
| `conversations.ts` | **D27** `scanContainers`×3<br>**T1** `convBase`、`addRecord` |
| `deleted-machine.ts` | **C1** `stopDeletedMachine` |
| `delivery-flow.ts` | **D17** `deliveryFlowOf`×2<br>**S5** `deliveryFlowOf`×2<br>**A2** `deliveryFlowOf` |
| `detach-changes.ts` | **D5** `LeftoverChoice`、`choicesOf`×2<br>**T1** `failed`、`exportLeftover`<br>**C1** `docker` |
| `detach-front.ts` | **D9** `SendResult`、`createFrontDetach`×4<br>**C1** `createFrontDetach` |
| `detach-record.ts` | **S4** `changeOf`<br>**T1** `changeOf`<br>**C1** `readDetachRecord` |
| `detach-removal.ts` | **C1** `readInventory`、`removeResources`、`measureResources`×2 |
| `detach.ts` | **D5** `carryOut`<br>**T1** `carryOut`<br>**C1** `hookedContainers`、`removeAll`×2、`deleteRegistration`、`detachMachine`、`finishDetach`、`removeSettled` |
| `dev-container-relay.ts` | **D27** `DevContainerRelayDeps`、`own`、`ChoiceEvents`<br>**T1** `newContainerId`、`createChoiceBook`<br>**C1** `createDocumentPlacer` |
| `dev-containers.ts` | **T1** `sourceOf`×2<br>**T4** `scanDevContainers`×2<br>**C4** `statOwner`、`quietRunner`、`readDevContainerChoices` |
| `diagnosis-reading.ts` | **H7** `MASK`、`LogRange`<br>**S5** `shownOf`、`readLastTrouble`<br>**T3** `newestOf`、`readShownLines`<br>**C4** `parsedLine` |
| `diagnosis.ts` | **H5** `WITHHELD_TEXT`×2、`troubleText`<br>**D23** `resultFile`×2、`problemText`<br>**S7** `askOf`×2<br>**A5** `problemText`<br>**C4** `askOf` |
| `docker-config.ts` | **C4** `readUserConfig` |
| `docker-engine.ts` | **A5** 先頭 |
| `docker-operations.ts` | **H3** `OPERATIONS`<br>**D17** `operationName`<br>**S1** `runDockerOperation` |
| `docker-operations/area.ts` | **H5** `DockerOperationDeps`×2<br>**D5** `refuse`<br>**D16** `outcomeOf` |
| `docker-operations/session-collector.ts` | **D16** `findCollector` |
| `docker-operations/session-host.ts` | **D5** `mustOwnVolume`<br>**D9** `mustBeAllowed`<br>**D16** `settled` |
| `docker-operations/session-instructions.ts` | **H5** `partsOf`<br>**D16** `INSTRUCTION_OPERATIONS`×3 |
| `docker-operations/session-one-offs.ts` | **D16** `consultationOf`、`oneOffOf` |
| `docker-operations/session-steps.ts` | **H5** `execOf` |
| `docker-operations/session-values.ts` | **H5** `NOT_RECEIVED` |
| `docker-operations/streams.ts` | **C1** `createExecStreams`×2 |
| `editor-files.ts` | **D22** `textOf`×2、`locate`、`missingPath`×2、`resolvePath`×2、`findIn`、`grepIn`、`listFolder`、`readText`×2、`writeText`、`renameSource`×2、`renameFile`×3、`createEditorFiles`、`editorFilesCommand`<br>**T1** `findIn`、`grepIn`<br>**A2** 先頭、`RepositoryClone`、`Workspace`、`EditorFilesDeps`、`EditorFiles`、`Reach`、`watchFiles`、`createEditorFiles`、`sessionRepositories`<br>**C4** `textOf`、`readOthers`×2、`missingPath`、`entryOf`、`renameFile`×2、`watchFiles`、`editorFilesCommand` |
| `editor.ts` | **D19** `createEditorLinks`×5<br>**S1** `createEditorLinks`<br>**C1** `parseJson`、`createEditorLinks`×2 |
| `feature-usage.ts` | **D23** `resultFile`<br>**T1** `readOutcomeOf` |
| `guide-mode.ts` | **D6** `createGuideModeHolder`×3 |
| `hook-settings.ts` | **A5** `withBypassAccepted`<br>**C4** `readSettings`、`settingsWithHook`×3 |
| `hook.ts` | **S5** `speaksToPerson`、`noteBackground`、`devContainerPlace`、`containerPlace`、`hookInstallCommand`<br>**T1** `noteProjects`<br>**A2** `guideNews`<br>**C4** `hookCommand`×2、`copyHandoffs`、`startSession`、`speaksToPerson`、`writeSession`、`claudeProcess`、`startWorking`、`containerPlace` |
| `install.ts` | **C4** `stableNodePath`、`findCommandDirs` |
| `interruptions.ts` | **T4** `createInterruptions`×2<br>**C4** `createInterruptions`×2 |
| `keys.ts` | **C4** `existingKeyFiles` |
| `keystore.ts` | **D17** `failureDetail`<br>**T6** `failureDetail`、`CommandFailed`<br>**C4** `createProbe`×3、`buildHelper` |
| `local-env/containers.ts` | **H1** `LocalEnvFailure`<br>**D9** `LOCAL_ENV_FAILURE_CODES`×2 |
| `local-env/envs.ts` | **D9** `createRaiser`×3<br>**D17** `createKeeper`×4、`createLocalEnvs`×2<br>**C1** `createOrder`、`createKeeper` |
| `local-env/gate.ts` | **S4** `readGateKey`<br>**A5** `Gate`<br>**C4** `readGateKey` |
| `local-env/images.ts` | **C1** `oneAtATime` |
| `local-env/lifetime.ts` | **S4** `lastRequestAt`<br>**C4** `jsonOrNull` |
| `local-env/nd-app.ts` | **D23** `resultFile`、`show`×2<br>**A5** `USAGE`<br>**C4** `readRepository`×3、`ndAppCommand` |
| `local-env/records.ts` | **D17** `localEnvRecord`<br>**C4** `readLocalEnvRecords` |
| `local-env/sessions.ts` | **C4** `readSaved`、`createEnvSessions` |
| `local-env/start.ts` | **D9** `waitForPort`、`checkMemory`<br>**C1** `raise` |
| `logs.ts` | **H3** 先頭<br>**T1** `dateOf`<br>**C1** `rotateLogs`×2、`openLog`×3 |
| `main.ts` | **A2** `USAGE`×2<br>**C4** `COMMANDS` |
| `message-images.ts` | **D15** `Entry`、`createMessageImages`×4<br>**C1** `isDirectory`、`putImage`、`pruneImages` |
| `message-landing.ts` | **T1** `hasLanded`<br>**C4** `hasLanded`×2 |
| `messages.ts` | **D15** `planMessages`×3<br>**D17** `FileKind`、`messageStateOf`、`putMessage`×2、`endWork`、`waitForInterrupt`、`closeSessionMessages`<br>**A5** `endWork`、`waitForInterrupt`<br>**C1** `isDirectory`、`putMessage`×2、`waitForInterrupt`、`waitForMessage`×3 |
| `nd-browser.ts` | **D23** `failedFile`、`connectResult`、`statusResult`、`REFUSALS`、`END_REASONS`、`connect`<br>**S7** `connect`<br>**T1** `connect`<br>**C4** `speak` |
| `ndf-auth-outputs.ts` | **D17** `RELAY_STATES`、`relayStateOf`×2<br>**S5** `urlIn`、`codeIn`、`ndfResultOf`、`statusesOf`<br>**T1** `textOf`、`statusesOf`<br>**C4** `ndfResultOf`、`statusesOf` |
| `ndf-auths.ts` | **D16** `createReports`、`settle`、`prepare`×3、`createClaudeLogins`×5、`createDeviceLogins`×3、`handleLogin`×2、`createNdfAuthManager`×3<br>**C4** `prepare`、`stopLogin`、`createHoldSweep`、`createStatusReader`、`createClaudeLogins`、`createNdfAuthManager` |
| `ndf-runs.ts` | **H1** `failureOf`×2<br>**D17** `NdfCommandResult`、`answerSupervisor`、`RanNdf`、`runNdf`×3<br>**S5** `failureOf`、`readItems`、`runApprovalOf`、`githubRepoOf`<br>**S6** `readSupervisorAskings`×2<br>**A1** `readSupervisorApprovals`、`UNKNOWN_VERSION`<br>**A5** `NdfCommandResult`<br>**C4** `readPlanFacts`、`failureOf`、`ndfTakesAnswers`、`readItems`、`githubRepoOf` |
| `ndf-setting-changes.ts` | **H2** `judge`×2<br>**D23** `createNdfSettingsWriter`×3<br>**C4** `parse`、`flagNamesOf` |
| `ndf-setting-pulls.ts` | **H1** `outcomeOf`<br>**H2** `failed`、`shownValue`<br>**D23** `answer`、`failed`、`createNdfSettingPulls`×6<br>**T1** `createNdfSettingPulls`×2<br>**A2** `createNdfSettingPulls` |
| `ndf-settings.ts` | **H1** `reasonText`<br>**H2** 先頭、`valuesOf`<br>**D6** `listFailure`、`createNdfSettingsReader`<br>**S5** `parseAll`、`ruleOf`、`definitionsOf`、`valuesOf`<br>**T4** `definitionsOf`×2、`valuesOf`×3、`readNdfSettings`<br>**C4** `outputOf` |
| `node-switch.ts` | **D16** `switchNode`×3<br>**S4** `nodeSwitchState`<br>**C4** `switchNode` |
| `onboarding-command.ts` | **S7** `jsonIn`<br>**T1** `issueOf`<br>**C4** `jsonIn` |
| `onboarding-issue.ts` | **T1** `issueTextOf`、`withHandedIssue` |
| `onboarding-repository.ts` | **S7** `createRepository`<br>**T1** `ownersOf`<br>**A5** `repositoryStatus` |
| `onboarding-session.ts` | **D17** `startSession`<br>**T1** `startSession`<br>**A5** 先頭、`Deps` |
| `os-notice.ts` | **D17** `createOsNotifier`×3 |
| `own-issues.ts` | **H5** 先頭、`unreadable`、`OwnIssuesDeps`×2<br>**D17** `REPOSITORY_ERRORS`×2、`REDMINE_ERRORS`×2<br>**S5** `askGithub`、`accountOf`、`readRound`、`readMine`×2<br>**T4** `foundOf`<br>**C2** `askGithub`、`askRedmine`、`readTickets`、`findOwnIssues`、`createOwnIssuesReader` |
| `own-service.ts` | **C4** `outputOf`、`readRecord` |
| `pc-diagnosis.ts` | **T1** `readFacts`<br>**C4** `registrationOf`、`readFacts`×2 |
| `pc-stops.ts` | **S4** `prepareStop`<br>**C1** `readSessionIds`、`isMachineStopped`、`settleStart`、`runningSessions`、`stillRunning`×2、`gitRunning`、`dockerStop`、`thaw`、`unpushedCommits`、`prepareStop`×2、`stopSession`、`finishQuit`、`startMachine`×2、`createStopOrders` |
| `plan-facts.ts` | **D17** `planFactsOf`<br>**S2** `planFactsOf`×5 |
| `power-watch.ts` | **C4** `startPowerWatch` |
| `questions.ts` | **D15** `planAnswers`×2<br>**S5** `listQuestions`、`closeQuestion`<br>**C4** `readJsonFile`、`exists`、`listQuestions`、`putAnswer`×2 |
| `queue-adds.ts` | **D23** `failed`、`recordSchema`、`outcomeOf`、`createQueueAdder`×2<br>**T6** `placed`、`createQueueAdder`<br>**A5** `FILE` |
| `queue-orders.ts` | **D23** `failed` |
| `receiving-keys.ts` | **C4** `ensureReceivingKey` |
| `register.ts` | **D16** `sendFirstHeartbeat`<br>**S3** `sendFirstHeartbeat`<br>**S7** `registerCommand`<br>**T1** `readSecretLine`<br>**C4** `parseApi` |
| `relay-chain.ts` | **T6** `continueChain`、`nextChain` |
| `relay-contents.ts` | **H2** `contentOf`×3<br>**D17** `UNAVAILABLE`、`CheckResult`、`CHECK_RESULTS`×6<br>**S5** `readGh`<br>**T3** `cut`、`filesOf`、`issueContent`<br>**C4** `readGh` |
| `relay-documents.ts` | **T1** `documentResolver`<br>**C4** `gitOf` |
| `relay-switch.ts` | **D17** `followSwitches` |
| `report-issue.ts` | **H6** `secretFindings`<br>**S7** `ndReportIssueCommand`<br>**T1** `lineAt`<br>**C4** `saidIn`、`readKnown`、`isPrivate`、`createIssue` |
| `rpc-peer.ts` | **H3** `RpcPeer`<br>**D19** `RpcUnanswered`×3、`createRpcPeer`×3<br>**C4** `createRpcPeer` |
| `run-talks.ts` | **D17** `RunTalkSenderDeps`、`createRunTalkSender`<br>**C4** `createRunTalkSender` |
| `run.ts` | **D19** `noteError` |
| `run/approvals.ts` | **D11** `createApprovals`×4<br>**T2** `createApprovals` |
| `run/area-files.ts` | **T1** `readAreaNames` |
| `run/areas/acceptance-tests.ts` | **D11** `createArea`<br>**C4** `readSaved` |
| `run/areas/auth.ts` | **T2** `createArea` |
| `run/areas/browser-connections.ts` | **D23** `createArea`×3 |
| `run/areas/diagnosis.ts` | **H7** `createArea`<br>**D23** `createArea`×4 |
| `run/areas/feature-usage.ts` | **D23** `createArea` |
| `run/areas/machine-detach.ts` | **D11** `createArea`×2 |
| `run/areas/ndf-settings.ts` | **D19** `createArea`×4 |
| `run/areas/secret-plans.ts` | **D23** `createArea` |
| `run/areas/secret-scans.ts` | **T2** `createArea` |
| `run/areas/session-handoffs.ts` | **D11** `createArea` |
| `run/areas/session-instructions.ts` | **D18** `createArea`<br>**T2** `createArea` |
| `run/areas/session-messages.ts` | **D23** `createArea`×2 |
| `run/areas/setting-plans.ts` | **D23** `createArea` |
| `run/areas/settings-backups.ts` | **D19** `createArea`×2<br>**C4** `createArea` |
| `run/chunk-collection.ts` | **D19** `createChunkCollection`×6 |
| `run/chunks.ts` | **D19** `createChunks`×2<br>**S3** `createChunks`×2 |
| `run/dev-watch.ts` | **D19** `createDevWatch` |
| `run/heartbeat.ts` | **D19** `createSessionList`、`createHeartbeat`<br>**S3** `createHeartbeat`<br>**T2** `createBody`、`createHeartbeat`<br>**T5** `placesToSend`、`createSessionList`<br>**C4** `createHeartbeat`×2 |
| `run/input-commands.ts` | **D15** `createInputCommands`×5 |
| `run/input-interrupts.ts` | **D15** `createInputInterrupts`×2 |
| `run/input-messages.ts` | **D15** `createInputMessages`×2 |
| `run/inputs.ts` | **D15** `planInputs`、`createInputs`×3<br>**T2** `createInputs` |
| `run/link.ts` | **D11** `UNREADABLE`、`isSettled`、`isUnanswered`、`Link`、`createLink`×3<br>**S3** `createLink` |
| `run/local-envs.ts` | **D9** `refused`、`createLocalEnvKeeper`×14<br>**T1** `localEnvNameFor`<br>**A2** `STOP_WAIT_MS`、`LocalEnvKeeperDeps`、`createLocalEnvKeeper`<br>**C1** `createLocalEnvKeeper`×2 |
| `run/notices.ts` | **D17** `endedSignature`、`createSessionStates`×2、`createLostSessions`、`createNotices`<br>**T4** `createQuestions` |
| `run/pauses.ts` | **C4** `createPauses`×2 |
| `run/polls.ts` | **D19** `createPolls`×2 |
| `run/queue-readings.ts` | **C4** `readSavedTitles` |
| `run/queues.ts` | **D19** `createQueues` |
| `run/snapshot.ts` | **D19** `createSnapshot`<br>**T4** `createSnapshot` |
| `run/storage.ts` | **D19** `createStorage`<br>**C4** `keeperDepsOf`、`createStorage` |
| `run/updates.ts` | **D16** `createUpdates`×2 |
| `runtime-container.ts` | **D19** `failureReasonOf`×2、`createFailureCount`×3、`receiver`×2、`giveUp`、`createChannelKeeper`×3、`ask`、`createRuntimeContainer`<br>**S1** `receiver`<br>**T1** `wrongFieldsOf`<br>**C1** `readRecord`、`createContainerCare`、`createFailureCount`、`createPartStore`×2、`createChannelKeeper`×2 |
| `runtime-update.ts` | **D16** `UpdateStep`、`apply`、`createExchange`、`createNodeMove`×2、`afterStep`、`createRuntimeUpdater`×5、`rollbackReason`×2<br>**S3** `readMarker`、`openOffer`、`createRuntimeUpdater`<br>**C4** `readMarker` |
| `schedule.ts` | **T2** `pickBatch` |
| `secret-check.ts` | **S5** `BODY_CHECKS`<br>**C4** `BODY_CHECKS`、`checkHttp`×2、`checkSecret`、`runSecretCheck` |
| `secret-read.ts` | **A5** `loginShellReader`<br>**C4** `loginShellReader`、`literalValue`、`readTransferValues` |
| `secret-scan.ts` | **D17** `READERS`×4<br>**T4** `scanSecretCandidates`<br>**C4** `quietly`、`parseObject` |
| `secret-transfer-plans.ts` | **D23** `resultFile`×2、`refusalText`×2、`showOutcome`×2、`createSecretPlanQueue`×2<br>**S7** `planEntriesOf`<br>**C4** `planRequestOf` |
| `service-probe.ts` | **D17** `connectOnce` |
| `session-approvals.ts` | **D28** `UnreadPlace`、`readSessionApprovalsOr`×2<br>**T5** `waitingPlaces`<br>**A1** 先頭、`SessionPlace`、`readWaiting`×2、`readSessionApprovalsOr`×2<br>**A2** `CLONE_PATH`、`cloneOf`<br>**C2** `cloneOf`、`trackerAt`、`isClosed` |
| `session-asks.ts` | **H2** 先頭、`verificationOf`×2、`askOf`×2<br>**D5** `AskAnswerResult`、`answerAsk`×2<br>**S2** `verificationOf`×2、`askOf`×2、`idOf`、`readAsks`<br>**T3** `cutter`×3 |
| `session-carry-asks.ts` | **C1** `orAbort` |
| `session-carry-git.ts` | **D16** `gitAt`、`findRepositories`、`packRepository`×3<br>**T3** `findRepositories`、`packRepository`×3<br>**C1** `findRepositories`、`packRepository`<br>**C2** `sizeOf`×2 |
| `session-carry-omitted.ts` | **D16** `createCarryOmittedStore`×2<br>**C1** `createCarryOmittedStore` |
| `session-carry-open.ts` | **D16** `refuseBroken`、`openCarry`×2<br>**C1** `openCarry`×3 |
| `session-carry-parts.ts` | **D16** `createCarryParts`×8 |
| `session-carry-receiver.ts` | **D16** `createCarryReceiver`<br>**C1** `createCarryReceiver`×2 |
| `session-carry-rest.ts` | **D16** `createCarryRest`×4<br>**S4** `createPendingRests`×2<br>**C1** `createPendingRests`、`createCarryRest`×3 |
| `session-carry-restore-git.ts` | **D16** `restoreRepository`<br>**C1** `isMissing` |
| `session-carry-restore.ts` | **D16** `invalid`、`restoreSessionCarry`<br>**S4** `noteRestarts`<br>**A2** `IMPORT_MS`、`importRecords`<br>**C1** `parseLine`、`Places`、`placeFiles`×3、`importRecords`、`restore` |
| `session-carry-seal.ts` | **D16** `encrypting`、`sealCarry`×3<br>**C1** `encrypting`、`sealCarry` |
| `session-carry-sender.ts` | **D16** `createCarryMaker`×2<br>**S4** `createCarryMaker`<br>**C1** `createCarryMaker`×4 |
| `session-carry-wait.ts` | **C1** `readCarryWaits` |
| `session-carry-work.ts` | **D16** `fileKeyOf`、`createCarryWork`×6<br>**S4** `createCarryWork`<br>**C1** `fileKeyOf`、`createCarryWork`×3 |
| `session-carry.ts` | **D16** `Collection`×5、`collectRecords`、`collectNdf`、`collectOutside`、`writePart`、`pack`×10、`packSessionCarry`<br>**S4** `Collection`×2<br>**T3** `Collection`<br>**C1** `Collection`、`talksOf`、`installedNdf`、`collectRecords`<br>**C3** `collectTalks`、`collectState`、`collectOutside` |
| `session-cloud-tokens.ts` | **C4** `openSealed` |
| `session-commands.ts` | **D15** `CommandSituation`、`commandStep`×3<br>**S5** `skillsOfListing`、`skillsOfLog`<br>**T4** `skillsOfListing`<br>**C4** `skillsOfLog` |
| `session-containers.ts` | **H1** `textOf`、`maskLines`<br>**H5** `LoggedInstruction`、`SessionManagerDeps`×2、`SessionManager`×4<br>**S5** `stepsOut`、`handedUrls`<br>**T6** `sessionNames`、`tail`<br>**A2** `IMAGE_DIR`、`SessionManager`<br>**C4** `stepsOut`、`containerImage` |
| `session-dockerfile-check.ts` | **C4** `sessionDockerfileCommand` |
| `session-generations.ts` | **T6** `createSessionGenerations`<br>**A5** `Kept` |
| `session-handoffs.ts` | **S5** `isHandoffFile`<br>**T3** `isHandoffFile`、`repositoryHandoffs`、`collectHandoffs`<br>**A2** `repositoryHandoffs`<br>**C3** `repositoryHandoffs`×3<br>**C4** `noteHandoffs`、`createRelayFileReader`、`readHandoffNote` |
| `session-image.ts` | **T1** `digest` |
| `session-jobs.ts` | **C1** `delegateJobs` |
| `session-jobs/area.ts` | **H5** `SessionJobsDeps`×2 |
| `session-jobs/auth-logins.ts` | **D16** `MISMATCH`、`STOPPED_PROBLEMS`×4、`stoppedStep`、`createLoginJobs`×3、`UNKNOWN_LOGIN_RESULTS`<br>**T1** `openDevice`<br>**C1** `openDevice`×2 |
| `session-jobs/auth.ts` | **S5** `createJobs`<br>**C1** `createJobs` |
| `session-jobs/carries.ts` | **D16** `Refused`、`refusedBy`、`UNKNOWN`<br>**C1** `createJobs`×3 |
| `session-jobs/dev-containers.ts` | **C1** `createJobs` |
| `session-jobs/editor.ts` | **D19** `createJobs` |
| `session-jobs/line-links.ts` | **D19** `openFilesLink`<br>**S1** `openBrowserLink`×2<br>**C1** `bodyOf`、`openFilesLink` |
| `session-jobs/queues.ts` | **D16** `UNKNOWN_RESULTS`×2 |
| `session-jobs/sessions.ts` | **D16** `createJobs`×2、`UNKNOWN_RESULTS` |
| `session-language.ts` | **S4** `readSessionLanguage`<br>**C4** `readSessionLanguage` |
| `session-links.ts` | **D19** `SessionLinkError`×2、`createSessionLinks`<br>**C1** `createSessionLinks`×2 |
| `session-manager/collector.ts` | **C1** `createCollector`×2 |
| `session-manager/consultations.ts` | **D16** `createConsultations`×2<br>**C1** `createConsultations` |
| `session-manager/container-files.ts` | **C1** `createContainerFiles` |
| `session-manager/container-tools.ts` | **C1** `createContainerTools` |
| `session-manager/container.ts` | **C1** `createContainers` |
| `session-manager/hooks.ts` | **C1** `createHooks`×2 |
| `session-manager/host.ts` | **H5** `createSessionHost`<br>**D16** `script`、`createSessionHost`×8<br>**S5** `createSessionHost`×2<br>**C1** `createSessionHost`×2 |
| `session-manager/image-upkeep.ts` | **D16** `createImageUpkeep`<br>**T1** `createImageUpkeep` |
| `session-manager/images.ts` | **D16** `createImageBuilder`<br>**T6** `buildStepWatch` |
| `session-manager/instructions.ts` | **H5** `createInstructions`×2<br>**D16** `createInstructions`×3 |
| `session-manager/materials.ts` | **T1** `createMaterials`<br>**C1** `createMaterials`×2 |
| `session-manager/missions.ts` | **D16** `createMissionPlacer`×4 |
| `session-manager/one-off-args.ts` | **D16** `createOneOffArgs`×2<br>**C1** `createOneOffArgs`×2 |
| `session-manager/pause.ts` | **D16** `createPauses`×3 |
| `session-manager/placed-plugins.ts` | **D16** `createPlacer`×5、`createPlacedPlugins`<br>**T4** `createPlacedPlugins`×3 |
| `session-manager/placed-projects.ts` | **A2** `createPlacedProjects`×2<br>**C1** `createPlacedProjects` |
| `session-manager/preparation.ts` | **D16** `createPreparation`×3<br>**C1** `createPreparation`×2 |
| `session-manager/project-images.ts` | **H1** `createProjectBuilds`<br>**D16** `createProjectImages`<br>**S5** `createProjectImages`<br>**T6** `createProjectBuilds`×2<br>**A2** 先頭、`ProjectBuilds`、`createProjectImages`×3<br>**C1** `createProjectBuilds`、`createProjectImages` |
| `session-manager/queue.ts` | **D1** `createInstructionQueue`<br>**C1** `createInstructionQueue` |
| `session-manager/running.ts` | **T4** `createRunning`<br>**C1** `createRunning` |
| `session-manager/secrets.ts` | **H5** 先頭、`createSecretPlacer`×4<br>**D16** `createSecretPlacer`<br>**C1** `createSecretPlacer`×7 |
| `session-manager/sidecar.ts` | **D16** `createSidecars`<br>**C1** `createSidecars` |
| `session-manager/standby.ts` | **S5** `standbyAtOf`<br>**C1** `createStandbys`×3 |
| `session-manager/start.ts` | **D9** `createStartStages`×3、`createStart`<br>**S5** `repositoryFactsOf`×2<br>**T4** `repositoryFactsOf` |
| `session-manager/stop.ts` | **S5** `leftOf`<br>**C1** `leftOf`、`createStops`×2 |
| `session-manager/tokens.ts` | **D16** `createTokenPlacer`×2<br>**C1** `createTokenPlacer` |
| `session-messages.ts` | **D8** `resultFile`×2、`ndSessionMessageCommand`<br>**S7** `ndSessionMessageCommand` |
| `session-numbers.ts` | **S4** `readSessionNumbers`<br>**C4** `readSessionNumbers` |
| `session-project.ts` | **S4** `readSessionProject`、`parseToldProject`<br>**A2** 先頭、`repositoryLine`、`PLAN_RULE`×2、`planText`<br>**C4** `readSessionProject`、`parseToldProject` |
| `session-queue-items.ts` | **H1** `queueItemSchema`、`safeText`、`verifiesOf`<br>**S2** `releaseItemOf`、`queueItemOf`×3<br>**T4** `numbersOf`、`queueItemOf`×2 |
| `session-queues.ts` | **H1** 先頭、`savedTitlesFile`、`talkSchema`、`Run`、`readStopMarks`、`unstartedRunOf`<br>**H8** `redmineProject`<br>**D17** `TICKET_FAILURES`、`readJson`×2、`Detail`、`readDetail`、`detailOf`、`askIssues`、`TITLE_MISSING`×2<br>**S2** `stepOf`×2、`queueTalkOf`×3、`queueRunOf`×2<br>**S5** `readJson`、`repoPathOf`、`readPlan`×2、`outsideOf`、`outsideTotal`、`patrolsOf`×2、`trackerOfProject`×2、`readRuns`、`readFlowingIssues`、`readDetail`、`askGithub`、`askIssues`×2、`readTicket`×2、`askTickets`、`readStopMarks`×2<br>**T1** `queueRunOf`<br>**T2** `askTickets`、`readRepos`×2、`readDetails`<br>**T3** `stepOf`<br>**T4** `stepSchema`、`queueTalkOf`、`talksOf`、`readPlan`×2、`patrolsOf`×2、`newestFirst`、`readPlaces`、`readSessionQueue`<br>**A2** `IN_REPO`、`inSubRepo`×2、`IN_SUB_REPO`、`IN_STOPPED_REPO`、`RUNS_IN_CLONE`、`ISSUES`、`TICKETS_MAX`、`STATES_EVERY_MS`、`IssueState`、`IssueFacts`、`TALK_PATHS_MAX`×2、`MAIN`、`Run`、`ndfIn`、`inMainRepo`、`repoPathOf`×3、`patrolRepo`、`RepoRun`、`detailOf`、`titleOf`、`StopMarks`、`stoppedRepo`×2、`readStopMarks`、`RunsRead`、`RepoReads`×3、`readRepos`×3、`Naming`、`namingOf`×3、`readPlaces`、`unstartedRunOf`×2<br>**C4** `readJson`、`trackerOfProject`、`readFlowingIssues`、`askGithub`、`readTicket`、`readStopMarks`、`execOf` |
| `session-secrets.ts` | **H4** 先頭、`SessionValues`×2、`REDACTED`×2、`Mask`、`maskOf`、`countOf`、`screenMaskOf`、`maskedJson`<br>**T1** `maskOf`<br>**C4** `createSecretReceiver`、`maskedJson` |
| `session-shell.ts` | **H5** `ndfInSession`、`sessionRunner`、`maskedRunner`、`maskUnknown`、`BothResult`<br>**C4** `bothRunner` |
| `session-status.ts` | **H5** 先頭、`SharedRead`、`StatusReads`、`createStatusReads`<br>**A2** 先頭、`createStatusReads` |
| `session-terminals.ts` | **D22** `openLiveTerminal`×2、`createSessionTerminals`×10<br>**T1** `createSessionTerminals` |
| `sessions.ts` | **D27** `StatusFileResult`、`readStatusFile`×6、`TranscriptCheck`、`checkTranscriptPath`×8<br>**S4** `readWork`、`parseSessionFile`、`listSubagents`<br>**T1** `listSessions`、`parseSessionFile`、`checkTranscriptPath`<br>**C3** `listSubagents`<br>**C4** `readBackground`、`readSessionFile`、`readSmallFile`、`readStatusFile`、`realpathOrNull`、`checkTranscriptPath`、`readToolUseId`×2 |
| `setting-plans.ts` | **D23** `resultFile`、`refusalText`×2、`ndSettingsCommand`×2<br>**S7** `readPlanFile`、`readArgs`<br>**A5** `USAGE`、`addPcGuide`<br>**C4** `readPlanFile` |
| `settings-backups.ts` | **D23** `writeSettingsBackup` |
| `setup.ts` | **D16** `placeBundledNode`、`registrationSender`×2<br>**S3** `claimRegistration`、`confirmRegistration`、`messageOf`<br>**S7** `checkedApi`<br>**T1** `setupCommand`<br>**C4** `removeCreated`、`registrationSender`×2 |
| `shared-documents.ts` | **H6** `readDocument`<br>**T1** `tail`<br>**C4** `parse`、`sharedMockRef`、`heldVersion`、`readDocument`×2 |
| `socket.ts` | **D19** `WakeCloseReason`、`connectWake`×9<br>**C4** `connectWake`×2、`messageType` |
| `state.ts` | **S4** `readState`<br>**C4** `readState`、`writeSmall` |
| `status.ts` | **D17** `SnapshotSession`、`RuntimeSnapshot`、`printSessions`<br>**C4** `isPaused`、`writeRuntimeStatus`、`readRuntimeStatus`、`statusReport`、`pauseState` |
| `statusline.ts` | **S5** `resolveThresholds`<br>**C4** `readWorkspace`×2、`runDisplay`、`recordStatus`、`statusSession`、`resolveThresholds` |
| `stopped-session.ts` | **H1** `TOKEN_TAIL`、`withoutSecretShapes`×4<br>**H5** `StoppedSessionReads`、`readStoppedSession`<br>**D17** `stoppedTerminal`、`readStoppedSession`<br>**T1** `readStoppedSession`<br>**C4** `readRelay`×2 |
| `storage-asks.ts` | **H1** `JudgeRefusal`、`reasonText`<br>**D5** `JudgeRefusal`、`parseJudgeAnswer`×4、`StorageDecisionLine`×2、`ActionOutcome`、`answerOutcome`、`createStorageAsks`×5、`createStorageActions`×4、`ndStorageCommand`<br>**S4** `createStorageAsks`<br>**S7** `parseJudgeAnswer`、`ndStorageCommand`<br>**T1** `candidateId`、`judgeNames`<br>**T4** `createStorageAsks`×2<br>**C4** `parseJudgeAnswer`、`createStorageAsks`×4、`createStorageActions`、`createJudgeRunner` |
| `storage-cleanup.ts` | **D5** `startCleanupSidecar`×3、`cleanStopped`<br>**C1** `containerActivity`、`toolsOf`、`createStorageCleaner` |
| `storage-log.ts` | **S4** `logLineOf`×2、`createStorageLogSender`<br>**C4** `logLineOf`、`createStorageLogSender` |
| `storage-notices.ts` | **D17** `createStorageNotifier`<br>**S4** `createStorageNotifier`<br>**T4** `createStorageNotifier`×2<br>**C4** `createStorageNotifier`×2 |
| `storage-recovery.ts` | **C1** `guardStream`、`createReserveKeeper` |
| `storage-reserve.ts` | **C1** `nodeFs`×4、`createReserve`×2 |
| `storage-target.ts` | **C4** `parseInfo`、`execText`、`createMacDockerDisk`×2、`createTargetResolver` |
| `storage.ts` | **D17** `createMeasureWatch`<br>**S5** `machineReport`<br>**T1** `dateOf`<br>**T4** `createBreakdowns`、`machineReport`<br>**C4** `parseVerboseDf`、`readHistory`、`pruneHistory`、`measurePath`、`vdiskBytes`、`dfItems`、`dockerText`、`runningItems`、`deliverHostDisk` |
| `sub-patrols.ts` | **A2** 先頭、`schemaAnswer`、`takesPatrols`、`isReadable`、`NEEDED`、`NO_OTHERS`、`OLD_RULE`、`valueText`、`subPlanText`×7、`subPatrolsText`×3<br>**C4** `readSubPatrols` |
| `tail.ts` | **C4** `watchFiles`×3 |
| `terminal.ts` | **D17** `interruptResponse`×2<br>**T1** `awaitsChoice`<br>**C4** `capture`、`settleTerminal`、`interruptResponse`、`typeCommand` |
| `triage-ledger.ts` | **H1** `reasonOf`、`ledgerEntryOf`<br>**S4** `readLedger`、`requestsOf`、`butlers`<br>**C4** `readLedger`、`requestsOf`、`butlers`、`claudeProjectsDirs`、`butlerTranscripts`×4、`ndApprovalsStatsCommand` |

### セッションのコンテナのスクリプト

`apps/nd-runtime/session/` からの場所。

| ファイル | 組と関数 |
| --- | --- |
| `parts/commands/butler.sh` | **A2** 先頭 |
| `parts/commands/clone.sh` | **A2** 先頭 |
| `parts/commands/editor-files.sh` | **A2** 先頭 |
| `parts/commands/project.sh` | **A2** 先頭 |
| `parts/commands/standby.sh` | **D16** 先頭 |
| `parts/commands/start.sh` | **A2** 先頭 |
| `parts/commands/stop.sh` | **D16** 先頭<br>**A2** 先頭 |
| `parts/commands/sub-patrols-pull.sh` | **A2** 先頭×5 |
| `parts/commands/sub-patrols-request.sh` | **A2** 先頭 |
| `parts/commands/sub-patrols.sh` | **A2** 先頭 |
| `parts/commands/ticket-scan.sh` | **A2** 先頭 |
| `parts/guides/0100-base.sh` | **A2** 先頭 |
| `parts/guides/0700-dockerfile.sh` | **A2** 先頭 |
| `parts/guides/1300-ticket-scan.sh` | **A2** `ticket_scan_guide` |
| `parts/guides/1600-cloud.sh` | **A2** `cloud_guide` |
| `parts/guides/1700-problem-report.sh` | **H6** `tell_problem_report` |
| `parts/shared/handoffs.sh` | **D16** `handoff_left`、`handoff_all` |
| `parts/shared/onboarding.sh` | **A2** `onboarding_guide` |
| `parts/shared/plan.sh` | **A2** 先頭×2<br>**A6** `join_plan` |
| `parts/shared/project.sh` | **A2** 先頭 |
| `parts/shared/repositories.sh` | **A2** `open_to_all`<br>**A6** `clone_subs` |
| `parts/shared/runs.sh` | **A2** `interruptible`、`runs_in` |
| `parts/shared/sub-patrols.sh` | **A2** 先頭×4、`takes_sub_patrols`、`mark_sub`、`without_patrol`、`nameable_subs`×3<br>**A6** `awaiting_mark`、`hold_subs` |
| `parts/shared/ticket-scan.sh` | **A2** 先頭 |
| `project.Dockerfile` | **A2** 先頭 |

### API: 手元のマシン

`apps/api/src/modules/machines/` からの場所。

| ファイル | 組と関数 |
| --- | --- |
| `detach-rows.ts` | **D17** `hasList`、`detachWantedFor` |
| `endpoint.ts` | **D1** `conflictResponse`×3<br>**D2** `sessionCarryClaim`、`featureUsageGet`<br>**D3** `createMachineHandler`、`acceptedRequest`、`commitAndReply`、`heartbeatExchange`、`chunksCreate`、`runTalkChunkCreate`、`inputsList`、`inputResultsCreate`×2、`approvalsCreate`、`approvalAnswersList`、`approvalAnswerResultsCreate`×2、`approvalTriagesCreate`、`sessionInstructionsList`、`sessionReportsCreate`、`sealedExchange`、`sessionHandoffsCreate`、`consultationDiffsCreate`、`sessionHandoffGet`、`sessionCarryClaim`、`sessionCarryExchange`、`receivingKeysCreate`×2、`receivingKeysList`、`authLoginsList`、`authReportsCreate`、`secretScansList`、`secretScanResultsCreate`、`secretTransferPlansCreate`×2、`settingPlansCreate`×2、`githubRequestsUpdate`、`settingsBackupsGet`、`settingsBackupsUpdate`、`sessionMessagesCreate`×3、`acceptanceTestsCreate`、`browserConnectionCreate`、`browserConnectionGet`、`featureUsageGet`、`secretTransfersList`、`secretTransferDeliver`×3、`secretChecksList`、`secretCheckResultCreate`、`ndfSettingReportsCreate`、`ndfSettingsList`、`ndfSettingResultsCreate`、`runtimeUpdatesCreate`、`detachChangesUpdate`×2、`registrationDelete`<br>**D5** `sessionCarryClaim`×2、`sessionCarryExchange`×2<br>**D6** `handle`<br>**D10** `acceptedRequest`×2、`chunksCreate`、`runTalkChunkCreate`<br>**D18** `sealedWhenOn`、`receivingKeysCreate`、`receivingKeysList`、`browserConnectionGet`<br>**D19** `createMachineHandler`×2、`signed`<br>**D24** `SEALED_REFUSALS`×4<br>**S1** `approvalsCreate`、`approvalAnswersList`、`approvalAnswerResultsCreate`、`approvalTriagesCreate`、`sessionInstructionsList`、`sessionReportsCreate`、`sealFor`×4、`sessionHandoffsCreate`、`consultationDiffsCreate`、`sessionHandoffGet`、`sessionCarryClaim`、`sessionCarryExchange`、`receivingKeysCreate`、`receivingKeysList`、`authLoginsList`、`authReportsCreate`、`secretScansList`、`secretScanResultsCreate`、`secretTransferPlansCreate`、`settingPlansCreate`、`githubRequestsUpdate`、`settingsBackupsGet`、`settingsBackupsUpdate`、`sessionMessagesCreate`、`acceptanceTestsCreate`、`browserConnectionCreate`、`browserConnectionGet`、`featureUsageGet`、`secretTransfersList`、`secretTransferDeliver`、`secretChecksList`、`secretCheckResultCreate`、`ndfSettingReportsCreate`、`ndfSettingsList`、`ndfSettingResultsCreate`、`runtimeUpdatesCreate`、`detachChangesUpdate`、`registrationDelete`<br>**A3** `settingsBackupsUpdate`<br>**C2** `acceptedRequest` |
| `features.ts` | **T1** `runtimeFacts` |
| `heartbeats.ts` | **D3** `HeartbeatResult`、`heartbeatsCreate`×2<br>**D19** `afterCommit`<br>**S1** `heartbeatsCreate`<br>**T5** `mergePlaces`×2 |
| `limits.ts` | **D10** `quotaStateOf` |
| `machine-auth.ts` | **D1** `machineAuditEntry`、`authenticateMachine`、`writeRejectRecord`×2<br>**S1** `machineIdsOf`<br>**C2** `registrationJwkOf` |
| `machine-detaches.ts` | **D2** `machineDetachesCreateHandler`<br>**D3** `answered`<br>**D4** `machineDetachesCreateHandler`、`started`、`answered`<br>**D5** `detachReport`×2<br>**D6** `detachConnected`<br>**A3** `detachReport` |
| `machine-stops.ts` | **D2** `machineStopsCreateHandler`、`machineStartsCreateHandler`<br>**D4** `machineStopsCreateHandler`、`machineStartsCreateHandler`<br>**D6** `machineStopsCreateHandler`×2、`machineStartsCreateHandler` |
| `receiving-keys.ts` | **A3** `readKey` |
| `registrations.ts` | **H6** `connectedText`<br>**D1** `NOT_CONFIRMING`、`stepOf`×2、`confirm`<br>**D2** `NOT_FOUND`<br>**D9** `LIMIT_REACHED`<br>**S1** `registrationCodeParts`、`claim`、`confirm`<br>**C2** `registrationRequest` |
| `registry.ts` | **D1** `KEY_RETIRED`<br>**D2** `NOT_FOUND`<br>**D9** `LIMIT_REACHED`<br>**D19** `cutConnection`<br>**T2** `machinesListHandler` |
| `rows.ts` | **D3** `buildRetire`、`rotateTokens`、`commitMachineRequest`×2<br>**S1** `commitMachineRequest`<br>**T1** `decodeJtis`、`rotateTokens`×2、`commitMachineRequest` |
| `runtime-updates.ts` | **D2** `NOT_FOUND`<br>**D6** `machineRuntimeUpdateHandler`×2<br>**D17** `underway`、`runtimeUpdateView`、`runtimeUpdateWanted` |
| `socket.ts` | **D1** `socketConnect`<br>**D3** `socketConnect`<br>**D10** `socketConnect`×2 |
| `storage-alerts.ts` | **D2** `storageAlertAcknowledgeHandler`<br>**D4** `storageAlertAcknowledgeHandler`<br>**D17** `causeIn`、`silencePart`、`noticeSilentMachines`<br>**T4** `noticeWrite`<br>**A3** `WatchDeps` |

### API: 手元の会話とセッション

`apps/api/src/modules/local/` からの場所。

| ファイル | 組と関数 |
| --- | --- |
| `accept.ts` | **D3** `MessagesCreateResult`、`messagesCreate`×2<br>**D10** `messagesCreate`<br>**S1** `messagesCreate` |
| `acceptance-start-handler.ts` | **D2** `NOT_FOUND`<br>**D4** `acceptanceStartHandler`<br>**D5** `isResendable`<br>**D7** `openOrganizer`×2<br>**T3** `startText` |
| `acceptance-tests.ts` | **D2** `acceptanceTestsCreate`<br>**D18** `acceptanceTestsCreate` |
| `browser-connections.ts` | **D1** `openHandler`×2<br>**D2** `NOT_FOUND`、`browserConnectionsCreate`<br>**D4** `openHandler`×2、`chooseHandler`、`extendHandler`、`closeHandler`×2<br>**D7** `openHandler`×2、`chooseHandler`×2、`browserConnectionsCreate`<br>**D17** `STOPS`、`createDeveloperConnectionReader`、`listHandler`、`recordEnd`、`endBrowserConnections`<br>**D18** `browserConnectionsCreate`<br>**T2** `browserInstructions`<br>**T4** `browserConnectionsCreate`<br>**C2** `isSignedBy` |
| `cloud-tokens.ts` | **D4** `issueCloudTokens`<br>**D24** `issueCloudTokens`×4 |
| `consultation-diffs.ts` | **D12** `missionPushWrites`、`consultationDiffsCreate`×2 |
| `consultation-materials.ts` | **S1** `materialsFor`<br>**T4** `progressOf`、`materialsFor`×2 |
| `consultations.ts` | **C2** `isWorkRepositoryPrivate` |
| `context-extensions.ts` | **D2** `answerHandler`<br>**D4** `answerHandler`×3<br>**A3** 先頭、`refuse` |
| `dev-containers.ts` | **D2** `devContainersUpdateHandler`<br>**A3** `pendingOf` |
| `editors.ts` | **D2** `NOT_FOUND`<br>**D4** `sessionCheck`、`openHandler`、`extendHandler`×2<br>**D6** `openHandler`<br>**D7** `openableSession`×2<br>**D19** `closeEditors`<br>**T2** `editorInstructions` |
| `github-requests.ts` | **D2** `NOT_FOUND`<br>**D4** `answerHandler`×2、`dismissHandler`<br>**D5** `answeredState`×3、`isUndelivered`<br>**D17** `shownState`、`patchRow`、`ANSWER_OUTCOMES`、`githubNoticeText`×2、`recordResult`<br>**D20** `isAsked`<br>**T2** `githubRequestsUpdate`<br>**C5** `hasGithubRequests` |
| `handovers.ts` | **D2** `handoverOf`<br>**D4** `handoverOf`×2<br>**D5** `handoverOf`、`interruptedHandover`<br>**D6** `handoverOf`<br>**D29** `handoverOf`×3<br>**A4** `HandItem` |
| `input-images.ts` | **D3** `localInputImagesCreateHandler` |
| `inputs.ts` | **D1** `openSession`<br>**D2** `NOT_FOUND`<br>**D3** `inputImagesOf`、`localInputsCreateHandler`<br>**D4** `INPUT_CLOSED`、`localInputsCreateHandler`<br>**D5** `ALREADY_DELIVERED`、`localInputsInterruptHandler`、`withdrawn`、`localInputsWithdrawHandler`<br>**D6** `checkImageSession`、`inputImagesOf`<br>**D12** `inputResultsCreate`×4<br>**D19** `keepImages`<br>**D29** `openSession`<br>**S1** `inputsList`、`inputResultsCreate`<br>**T2** `keepInputs`、`inputsList`<br>**A3** `SHARED_MACHINES`、`hasInputs`<br>**C5** `hasInputs` |
| `local-envs.ts` | **D2** `NOT_FOUND`<br>**D7** `OFFLINE`、`NOT_RUNNING`、`REMOVING`<br>**D17** `localEnvsHeartbeat`<br>**T2** `localEnvsWanted` |
| `machine-concurrency.ts` | **D2** `machineConcurrencyUpdateHandler` |
| `machine-session-carry.ts` | **D2** `machineSessionCarryUpdateHandler` |
| `machine-teams.ts` | **D2** `machineTeamsUpdateHandler` |
| `mission-tokens.ts` | **D24** `issueMissionToken`<br>**T1** `issueMissionToken` |
| `ndf-auths.ts` | **D2** `NOT_FOUND`<br>**D3** `startHandler`、`updateHandler`<br>**D4** `startHandler`、`NOT_WAITING`、`LOGIN_CLOSED`<br>**D12** `afterPreparing`、`afterFailed`×3、`afterReport`、`authReportsCreate`×3<br>**D17** `CLOSED`、`isCancelled`、`loginView`×2、`code`、`cancel`<br>**S1** `authReportsCreate`<br>**T2** `updateHandler`<br>**C5** `hasAuthLogins` |
| `ndf-setting-changes.ts` | **D2** `NOT_FOUND`<br>**D3** `changeOnUser`<br>**D4** `STARTED`、`changeOnUser`、`createHandler`、`withdrawHandler`<br>**D7** `changeOnMachine`<br>**D12** `ndfSettingResultsCreate`×3<br>**D17** `getHandler`×2<br>**T2** `ndfSettingsForMachine`<br>**T6** `getHandler`×3<br>**A2** `getHandler`<br>**C5** `hasNdfSettingChanges` |
| `ndf-setting-pulls.ts` | **D2** `NOT_FOUND`<br>**D3** `dockerfileRefusal`×2、`changesRefusal`、`pullCreateHandler`<br>**D4** `withdrawnPull`、`dockerfileRefusal`、`changesRefusal`、`pullsForMachine`、`pullResultsCreate`<br>**D6** `dockerfileRefusal`、`pullTarget`<br>**D7** `changesRefusal`<br>**T2** `pullsForMachine`<br>**A2** `RECHECK_MS`、`CreateItem` |
| `ndf-settings.ts` | **D12** `ndfSettingReportsCreate`×2<br>**D19** `markViewed`<br>**A3** `markViewed` |
| `own-issues.ts` | **D2** `getHandler`、`addHandler`<br>**D4** `placeRefusal`、`addHandler`<br>**D6** `addHandler`<br>**D7** `placeRefusal`<br>**D10** `addHandler`<br>**D29** `addHandler`<br>**S5** `linkedGithubUsers`<br>**T4** `repositoryNames` |
| `parts/session-containers.ts` | **D12** `MachineRoutes` |
| `queue-asks.ts` | **D17** `isDeliverable`<br>**T6** `unhandledMark` |
| `queue-views.ts` | **D19** `markQueueViewed` |
| `quota.ts` | **T1** `dayOf` |
| `reads.ts` | **D2** `NOT_FOUND`<br>**D3** `ITEM_INVALID`<br>**D19** `touchReadMark`、`placeStateOf`×2<br>**A3** `livePlacesOf` |
| `relay-links.ts` | **D19** `acrossMachines` |
| `rows.ts` | **T4** `readSubagentSessions`<br>**C2** `requestIntervalOf` |
| `run-talks.ts` | **D3** `RunTalkChunkResult`<br>**D12** `runTalkChunkCreate`×3<br>**D19** `markTalkViewed`<br>**S1** `runTalkChunkCreate` |
| `secret-checks.ts` | **D2** `listHandler`、`createHandler`×5<br>**D6** `createHandler`<br>**D12** `SecretCheckOutcome`、`secretCheckUpdate`<br>**D17** `checkView`<br>**T2** `secretChecksList` |
| `secret-scans.ts` | **D2** `NOT_FOUND`、`secretTransferPlansCreate`、`transferNow`<br>**D12** `secretScansUpdate`×3<br>**D23** `transferNow`×2<br>**D29** `secretTransferPlansCreate`×2、`transferNow`<br>**T2** `secretScansList`<br>**C5** `hasSecretScans` |
| `secret-transfers.ts` | **D2** `NOT_FOUND`<br>**D3** `createHandler`<br>**D4** `createHandler`<br>**D5** `TransferDelivered`、`secretTransfersDeliver`×5<br>**D6** `createHandler`<br>**D17** `transferView`<br>**D29** `createHandler`<br>**T2** `secretTransfersList`<br>**C5** `hasSecretTransfers` |
| `session-carries.ts` | **D2** `NOT_FOUND`<br>**D5** `CarryAnswer`、`Part`、`partState`×4、`createCarry`、`completeCarry`、`getCarry`、`settleCarry`×2<br>**D19** `cleanUp`、`purgeExpiredCarries`<br>**T2** `purgeExpiredCarries`<br>**A3** `discardCarry`、`isUsable` |
| `session-clouds.ts` | **D4** `ChosenClouds`、`chooseClouds` |
| `session-containers/auto-resumes.ts` | **T6** `restedResumes` |
| `session-containers/consultations.ts` | **D4** `consultHandler`<br>**D6** `consultHandler`<br>**D29** `consultHandler`<br>**S5** `consultHandler` |
| `session-containers/creates.ts` | **D4** `continueWrites`<br>**D6** `continueWrites` |
| `session-containers/deliveries.ts` | **T4** `sessionPlugins`、`sessionProjects`×2、`sessionNumberLists`<br>**A2** `sessionProjects`、`isKept` |
| `session-containers/heartbeats.ts` | **D17** `isConversationLive`、`firstMessagesHeartbeat`<br>**D25** `matchActual`、`actualPatch`×3 |
| `session-containers/instructions.ts` | **D16** `sessionInstructions` |
| `session-containers/lists.ts` | **D19** `readApprovalMarks`<br>**A3** `readApprovalMarks` |
| `session-containers/names.ts` | **D4** `rename` |
| `session-containers/pauses.ts` | **D6** `pauseOrUnpause`×2 |
| `session-containers/queues.ts` | **H1** `escalateFailure`×2、`queueOrdersWanted`、`problemText`×2<br>**D7** `orderQueue`×2<br>**D17** `problemText`<br>**T6** `escalateFailure`×2、`dismissItem`、`triageMarks`、`problemText` |
| `session-containers/reports.ts` | **H1** `ReportOf`、`problemOf`<br>**D2** `restartChecked`<br>**D12** `placedSecrets`×2、`reportedSource`、`sessionReportsCreate`×6<br>**D16** `problemOf`、`afterHanded`、`afterReport`、`afterFailed`×5<br>**T6** `problemOf`、`placedSecrets` |
| `session-containers/resumes.ts` | **D4** `resumable`、`resume`、`restart`<br>**D6** `startMove`<br>**D9** `startMove` |
| `session-containers/rows.ts` | **D2** `NOT_FOUND`<br>**D4** `STATE_MISMATCH`、`patched`、`instruct`×2 |
| `session-containers/runs.ts` | **D6** `continueRun`<br>**D7** `continueRun`<br>**D17** `dismissRun`<br>**T6** `dismissRun` |
| `session-containers/secrets.ts` | **D9** `give` |
| `session-containers/starts.ts` | **D1** `allowedProject`<br>**D2** `allowedProject`<br>**D6** `consultationRefused`×2、`developmentRefused`<br>**D7** `allowedProject`、`startable`×2<br>**D9** `addContainer`<br>**D29** `allowedRepository` |
| `session-handoffs.ts` | **D26** `sessionHandoffsCreate`×2<br>**T4** `sessionHandoffsListHandler` |
| `session-messages.ts` | **D2** `NOT_FOUND`<br>**D4** `sessionMessagesDismissHandler`×2<br>**D8** `refused`、`sessionMessageCreate`×7 |
| `session-moves.ts` | **D4** `moveWrites`、`Claim`、`CLOSED` |
| `session-names.ts` | **T1** `startedName`、`legacyName` |
| `session-pauses.ts` | **D4** `pauseStart`×2 |
| `session-restarts.ts` | **D4** `restartStart`×2、`restartEnd` |
| `session-secrets.ts` | **D4** `Chosen`、`chooseSecrets`、`deliverSecrets`<br>**D9** `chooseSecrets`、`deliverSecrets`<br>**D24** `deliverSecrets`×3<br>**T2** `deliverSecrets`×3<br>**T4** `addedSecrets` |
| `setting-plans-import.ts` | **D3** `plannedOf`<br>**D9** `settingPlanImportHandler`<br>**D23** `SettingImportRefusal`、`draftsOf`、`settingPlanImportHandler`×2<br>**S5** `plannedOf` |
| `setting-plans.ts` | **D2** `moveToPlan`、`settingPlansCreate`<br>**D4** `settingPlansCreate`<br>**D23** `markWrite`、`planWrites`、`prepare`×3、`listHandler`×2、`importRefused`×2、`applySecretEntry`、`applyHandler`×4、`settingPlansCreate`×3<br>**S1** `isFormerChange`<br>**S5** `importRefused`<br>**A4** `accountCall` |
| `settings-backups.ts` | **D12** `settingsBackupUpdate`×3<br>**D17** `rewriteStoppedBackup`、`settingsBackupGet`<br>**D29** `SettingsBackupGiven`、`settingsBackupGet`<br>**A3** `settingsBackupGet` |
| `sub-patrols.ts` | **D2** `subPatrolsUpdateHandler`<br>**D3** `subPatrolsUpdateHandler`<br>**D6** `settingOf`<br>**D7** `subPatrolsUpdateHandler`<br>**D17** `STATES`、`Shown`、`shownChange`<br>**D29** `subPatrolsUpdateHandler`<br>**A2** 先頭、`MERGED_WAIT_MS`、`shownChange` |
| `terminal-rows.ts` | **D17** `closeWrite`、`terminalInstructions`、`settleTerminals`×2<br>**D19** `closeTerminals`<br>**T2** `terminalInstructions` |
| `terminals.ts` | **D1** `NOT_OWNER`<br>**D4** `CLOSED`、`closeHandler`<br>**D6** `openHandler`<br>**D7** `REFUSALS`×3、`openHandler`<br>**D9** `openHandler`×2 |
| `wake.ts` | **D19** 先頭、`ConnectionApi`、`createConnectionApi`、`wakeMachines`×2<br>**A3** `createConnectionApi` |

### API: 承認

`apps/api/src/modules/decisions/` からの場所。

| ファイル | 組と関数 |
| --- | --- |
| `answer-rules.ts` | **D17** `AnswerFields` |
| `answer.ts` | **D1** `answerableOf`<br>**D2** `answerableOf`<br>**D3** `answerableOf`<br>**D4** `answerableOf`×4<br>**D5** `isAnswerFor`、`approvalsAnswerHandler` |
| `answerable.ts` | **T3** `pullTitlesOf`<br>**C2** `pullRequestOf`、`pullTitlesOf` |
| `items.ts` | **H1** `approvalItems`×2、`returnedRow`<br>**D17** `returnedRow` |
| `material.ts` | **H1** `fitted`、`cleanEvidence`<br>**H2** `cleanAsk`×2、`cleanContent`、`cleanRelay`×2、`cleanVerify`、`cleanDesign`、`cleanMaterial`<br>**D17** `cleanContent`、`cleanDesign`、`cleanMaterial`×2<br>**T3** `fitted`、`cleanMaterial`×3 |
| `merge-check.ts` | **D5** `MergeCheck`、`mergeCheckOf`×3<br>**C2** `refusedNameOf` |
| `reads.ts` | **D2** `NOT_FOUND`<br>**T2** `newestApprovals`、`approvalsListHandler` |
| `requirement.ts` | **T3** `withApprovedCriteria`×2 |
| `session.ts` | **D12** `answerFailed`×2<br>**D13** `close`、`cancelUnwaited`×2、`approvalsHeartbeat`×2<br>**D14** `createApproval`×3<br>**D19** `noticeNow`、`approvalAnswers`<br>**T2** `approvalsHeartbeat`×2、`approvalAnswers`×2<br>**A2** `createApproval` |
| `triage.ts` | **H1** `plain`、`reasonOf`<br>**D21** `triageOnCreate`、`reportTimedOut`、`refused`、`applyEscalateFailure`×2、`applyWithdraw`×2、`applyAnswer`×3、`applyEscalate`×6、`applyOne`×4 |
| `urls.ts` | **H8** 先頭 |
| `waiting.ts` | **D13** `stateOf`<br>**T1** `approvalMarksOf` |

### そのほか

| ファイル | 組と関数 |
| --- | --- |
| `apps/api/src/entries/machine-socket-fn.ts` | **C1** `createSocketHandler` |
| `packages/core/src/redact.ts` | **H1** 先頭、`REDACTED`、`CYCLE`、`isSecretText`、`redact`、`copy`<br>**H2** `isSecretKeyValue`×2 |
