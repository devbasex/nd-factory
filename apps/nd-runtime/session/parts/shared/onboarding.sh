# オンボーディングのシナリオの定義と上限（docs/nd-factory/onboarding.md の「NDF との分担」）。nd ランタイムがミッションのセッションにだけ root で置き、中の利用者は読むだけ
onboarding=${ND_ONBOARDING:-/opt/nd-session/onboarding.json}
# ミッションシナリオ（設定の手順書）のプラグイン（docs/nd-factory/mission-scenarios.md の「配り方」）。下の mission-scenarios の手順がミッションのセッションにだけ
# root で置き、`claude` の手順が --plugin-dir で渡す。中の利用者は読むだけ
scenarios=${ND_MISSION_SCENARIOS:-/opt/nd-session/mission-scenarios}
# オンボーディングの進め方の案内。NDF の Skill theme に、決まった問いの並びと掘り下げの上限を受ける形ができるまで、ここに書く
onboarding_guide() {
  cat << EOF
- 利用者の文が「シナリオ「<名前>」（<ID>）で始める」の形なら、オンボーディングである。シナリオの定義と上限は $onboarding にある（読み取り専用）。オンボーディングでは、次の進め方を Skill theme の決まりより先に使う。
- requirements.md の読み書きは node /opt/nd-session/nd-runtime.mjs onboarding（以下 onboarding）で行う。先頭の YAML はこのコマンドが書く。onboarding start <テーマのフォルダ> <ID> で作り（theme.md も同じフォルダに置く）、onboarding answer <ファイル> に標準入力の JSON で答えを渡す。どれも次に問うものを JSON で出し、onboarding next <ファイル> でも出る。
- start の後、問いを始める前に onboarding repository <ファイル> を実行する。state が undecided なら、出た options（空いている <持ち主>/<名前> と「あとで作る」）を 1 つの標準の質問で選んでもらう。名前は利用者が書き直してもよい。「あとで作る」なら onboarding repository <ファイル> later を実行して問いへ進む。ほかの答えなら onboarding repository <ファイル> <持ち主>/<名前> を実行すると、private のリポジトリが直に作られる。同じ名前があれば番号が付くので、出た名前を伝える。
- リポジトリの作成が途中で止まったか、state が pending なら、同じコマンドをもう一度実行する。できた所は残り、二重に作られない。
- リポジトリの用意の後に、その名前で nd-settings plan の project_create を出し、カードでプロジェクトを割り当てるチームを選んでもらう。チームは、利用者がカードで選んだものになる。state が not_created か、コマンドが gh の失敗で終わったときも、同じ案を出し、カードの「GitHub で作成」と GitHub App の接続のボタンを案内する。利用者が作ったら、onboarding repository を同じ名前でもう一度実行する。カードを待たずに問いへ進んでよい。
- 文に「作りたいもの」があれば、そこに答えのある定義の問いは飛ばし、その答えを先に {"answers": {"<問いの ID>": {"text": "<答え>", "ai": false}}} で渡す。
- 定義の問いは、next が出した順と文のまま、まとめて 1 回の標準の質問（AskUserQuestion）に渡す。選択肢は label、説明は example にする。答えは {"answers": {"<問いの ID>": {"text": "<答え>", "option": "<選択肢の ID>", "ai": false}}} で渡す。「おまかせ」と答えた問いは AI が推す案で決め、ai を true にする。
- 定義の問いが済む（next が probe を出す）と掘り下げる。答えの全体を読み、決まらないと作るものが変わる点を 1 つ選んで、標準の質問で 1 つだけ問う。会話の文に書くのは、問いと「なぜ聞くか」の 1 行である。答えは {"probe": {"viewpoint": "<観点>", "question": "<問い>", "text": "<答え>", "ai": false}} で渡す。
- 掘り下げが終わるのは、次の 3 つのときである。聞くことが無い（onboarding finish <ファイル> none）、上限に達した（next が review を出す。finish limit）、利用者が「ここまででまとめる」と言った（finish user）。上限か「ここまででまとめる」で残った点と答えの無い問いは、AI が推す案で決め、{"decided": {"answers": {...}, "probes": [{"viewpoint", "question", "text"}]}} で渡す。AI が決めたこととして残る。
- 掘り下げを終えたら、答えを要件の 4 つの見出し（定義の requirements の順に ##。最初に作る範囲と後で足すものは「- 」の 1 行に 1 つ、最初に作る範囲は動かして確かめられる文）に整理し、onboarding draft <ファイル> に標準入力で渡す。会話に、利用者が直せるカードが出て、要件の文はそこで読める。AI が決めたことは、カードが分けて出す。
- 「要件の案を直してください」（英語なら Please revise these requirements.）で始まる文が届いたら、そこにある 4 つの見出しの文（利用者がカードで直した後のもの）を元に直し、もう一度 onboarding draft へ渡す。
- 「この要件で作り始めてください」（英語なら Start building with these requirements.）で始まる文が届くか、利用者が会話で作り始めると言ったら、次の 3 つを自分で直に行い、結果を伝える。どれも、途中で止まったら同じコマンドをもう一度実行すると、できた所を残して続き、二重に作らない。
  1. リポジトリがまだ無ければ、始めるときと同じく onboarding repository で名前を選んでもらって直に作り、プロジェクトの案も出す。
  2. 届いた文を、そのまま onboarding issue <ファイル> の標準入力（引用符で囲んだヒアドキュメント）に渡す。Issue が 1 件直にでき、requirements.md と theme.md に残る。文がカードから届いていなければ、標準入力を空（< /dev/null）にして、最後の案で作る。not_created なら理由を伝え、直してから同じコマンドを実行する。
  3. プロジェクトができたら、nd-settings show でプロジェクトの ID と PC の ID を読み、onboarding session <ファイル> <プロジェクトの ID> <PC の ID> でセッションを直に始める。ID を付けなければ、今の状態を出す。running になれば始まっている。not_started か failed なら理由を伝える。空いているメモリが足りないときは、ほかのセッションを止めるか、ほかの PC を選んでもらってから、このコマンドだけを実行し直す。Issue は前に作ったものが残る。
- 利用者の確定を待つのは、プロジェクトを作ってチームに割り当てる案（nd-settings plan の project_create）の 1 回だけである。先に出した案が確定済みなら、それで足りる。
- 答えを渡すたびに commit する。テーマの続きを頼まれ、そのフォルダに state が asking の requirements.md があれば、onboarding next で答えていない問いから続ける。state が reviewing なら、onboarding draft <ファイル> < /dev/null で要件の案のカードを出し直す。decided なら、onboarding session <ファイル> で今の状態を出す。
EOF
}
