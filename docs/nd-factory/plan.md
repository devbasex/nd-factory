# nd-factory 実装計画

何をどの順で作るかを書く。できればよいことと条件は [要求定義書](requirements.md)、作り方は [設計書](design.md) にある。

## 目指す姿

**初期開発のうちに、作る人が、手元のマシンのコンテナの中の Claude Code の会話をフロントで読み、問いに答え、文を送れて、`ndf run` の進み具合を見られる状態にする。** 反映先は検証環境だけで、公開と商用利用の準備は後に回す。

手元の会話は NDF の中継に頼らず、Claude Code の hook で見つける。NDF が中継とオーガナイザーを消すためである。

扱う会話は、コンテナの中のものだけにする。nd ランタイムもサービスもフロントも、PC のシェルの会話を扱わない（[残りの後片付け](detail/machines.md#会話を扱う範囲をコンテナの中だけにする)）。

## マイルストーン

上から順に届ける。属する Issue は、リンク先の GitHub のマイルストーンで見る。

| マイルストーン | 狙い |
| --- | --- |
| [01 手元の会話をフロントで使う](https://github.com/devbasex/nd-factory/milestone/1) | 作る人が、端末の前にいなくても手元の会話を読み、答え、送れるようにする。`ndf run` の進み具合も同じフロントで見られ、毎日の開発で使いながら直せる |
| [02 チームで使い始める](https://github.com/devbasex/nd-factory/milestone/2) | 作る人のほかの人も、サインインしてチームに入り、迷わず使えるようにする。招待と席の見分けなど、複数の人で使うと困る所を直す |
| [03 フロントから開発を流す](https://github.com/devbasex/nd-factory/milestone/3) | プロジェクトとリポジトリを登録し、フロントから課題を指して、手元のマシンで開発を流せるようにする。承認と通知もフロントで受け、終わりまで端末に戻らずに済む |
| [04 委任](https://github.com/devbasex/nd-factory/milestone/4) | AI のエージェントへ範囲と期限を決めて任せられるようにする。サービスが実行の場所を立てる形は 2026-12-18 に廃した（[要求定義書の「廃したもの」](requirements.md#廃したもの)） |
| [05 公開の準備](https://github.com/devbasex/nd-factory/milestone/5) | ほかの人が自分の AWS へ設置でき、サービスとしても公開できるようにする。本番の環境・監視・戻し方・退会・請求をそろえる |

## 波の表

マイルストーンごとに分けて書く。波の番号はマイルストーンごとに 1 から数える。

### 01 手元の会話をフロントで使う

| 波 | Issue | 待つもの |
| --- | --- | --- |
| 1 | [#399]・[#521]・[#363]・[#237]・[#498] | 無し |
| 2 | [#520]・[#402] | [#399] |
| 2 | [#400] | [#399]・[#521] |
| 2 | [#289]・[#299] | [#237]（同じ原因かを先に確かめる） |
| 2 | [#439]・[#291] | 無し |
| 3 | [#401] | [#400] |
| 3 | [#196] | 無し |
| 4 | [#403] | [#401] |
| 4 | [#460]・[#493] | [#196] |

文書の一式の移し替え（[#507]・[#509]・[#510]）は波の外で先に進める。

### 02 チームで使い始める

| 波 | Issue | 待つもの |
| --- | --- | --- |
| 1 | [#441]・[#461]・[#462]・[#290]・[#76]・[#445]・[#167] | 無し |
| 2 | [#555]・[#556]・[#557]・[#564] | 無し（1 の波の間に見つけた） |
| 3 | [#375] | GitHub のアカウントを使う人の操作。仲介の設置は済んでいる |

- 1 の波の 7 件には意味の依存が無い。同じファイルを触る組（[#441] と [#461]）も、衝突はマージの直前に解く
- [#375] は検証環境での人の操作が要るので、`ndf run` に流さず、手順をまとめて持ち主に頼む
- [#360] は、残っていた穴が [PR #524] で直っていたので、実装せずに閉じた

### 03 フロントから開発を流す

| 波 | Issue | 待つもの |
| --- | --- | --- |
| 1 | [#566] | 無し |
| 1 | [#5]（[#144]・[#259] を一緒に作る） | 無し |
| 1 | [#572] | 無し |
| 2 | [#6]（[#59]・[#87]・[#255] を一緒に作る） | [#566]・[#5] |
| 2 | [#7]（[#266] を一緒に作る） | [#566] |
| 2 | [#287] | [#5] |
| 3 | [#576] | [#6]・[#7] と、`ndf run --detach` の入った NDF |
| 3 | [#8]・[#285] | [#6] |
| 3 | [#29]（[#126] を一緒に作る） | [#6] |
| 4 | [#286]（[#94]・[#170]・[#293] を一緒に作る） | [#8] |

- 「一緒に作る」は、単独では動くものにならず、その機能を作る時に決めればよい Issue である。`ndf run` には、先に書いた Issue の番号だけを渡し、本文に一緒に作る Issue の受け入れ条件を写してから流す
- [#240]（署名つきの自動更新の守り）は、署名つきの自動更新の一部として作るので波に入れない（[起点のブランチの守り](detail/machine-security.md#起点のブランチの守り)）
- [#576] は、[#6] と [#7] から、NDF の `--detach` を待つ部分だけを分けたものである。ほかの部分は待たずに作れる
- [#119] は 04 へ移した。2026-12-18 に、サービスが実行の場所を立てる部分を本文から外した。[#258] は商用利用の開始の前に作るので 05 へ移した

### 03 フロントの作り直し

フロントを、Claude セッション中心に作り直す波である。会話と仕事の続きの分担は [設計書の決定 4](design.md#人の判断と仕事の続きを主にし会話は従にする決定-4)、ページと Issue の対応は [モックのページと操作](detail/web-routes.md#モックのページと操作) にある。波の番号は 1 から数え直す。

| 波 | Issue | 待つもの |
| --- | --- | --- |
| 1 | [#612] | 無し |
| 1 | [#613]・[#614]・[#615] | 無し |
| 2 | [#616] | [#612] |
| 2 | [#617] | [#613] |
| 3 | [#618]・[#621]・[#622] | [#616] |
| 3 | [#619] | [#613]・[#616] |
| 3 | [#620] | [#613]・[#615]・[#617] と、devbasex/ai-plugins#6000 |
| 4 | [#623] | [#614]・[#618] と、devbasex/ai-plugins#5996 |
| 4 | [#624] | [#618] |
| 4 | [#625] | [#618] と、devbasex/ai-plugins#5998・devbasex/ai-plugins#5999 |
| 4 | [#626] | [#617]・[#619] |
| 4 | [#627] | [#617]・[#618]・[#620] |
| 4 | [#628] | [#617]・[#621] と、devbasex/ai-plugins#5997 |
| 5 | [#629] | [#623]・[#624] と、devbasex/ai-plugins#6001 |
| 5 | [#630] | [#619]・[#621]・[#626]・[#627] |
| 5 | [#631] | [#616]・[#623] |
| 6 | [#632] | [#623]・[#625]・[#627]・[#628]・[#631] |

- 波は、スーパーバイザー（`ndf supervisor`）に Issue の依存として渡す。前の波の全部を待たず、待つものが済んだ Issue から始めてよい
- [#613] の結果で、[#617]・[#619]・[#620]・[#626]・[#628] の本文が変わりうる。始める前に読み直す
- [#615] と、反映の権限を変える部分は、AI がマージせずに止め、持ち主の承認を受ける
- 上の「03 フロントから開発を流す」の表のうち、[#29] は [#632] の後に流す
- 開発ループはスーパーバイザー（`ndf supervisor`）が受け持つので作らない。Windows の WSL2 の実機での確かめは予定しない

### ミッションモード

長期の課題で、どのマイルストーンも待たせない。最初の Issue は設計の [#803](https://github.com/devbasex/nd-factory/issues/803) で、承認が済んだ。[#806](https://github.com/devbasex/nd-factory/issues/806) の設計（[ndf-home で構想を進める場](mission-work.md)）も承認が済んだ。[#813](https://github.com/devbasex/nd-factory/issues/813)（[ndf-home のリポジトリとテーマ](detail/work-repository.md)）と、[相談のコンテナ](detail/work-repository.md#相談のコンテナ) とテーマのページでの相談ができ、[#804](https://github.com/devbasex/nd-factory/issues/804) の切り替えと最初のページ（前の [ミッションモード](mission-mode.md)）もでき、[#805](https://github.com/devbasex/nd-factory/issues/805) の [異常の種類と対策](mission-mode.md#異常の種類と対策) もできた。[#1573](https://github.com/devbasex/nd-factory/issues/1573) の子の [#1596](https://github.com/devbasex/nd-factory/issues/1596) で、切り替えと最初のページと異常の行・テーマのページの相談の欄をやめ、ミッションのセッションへ移した（[ミッションのセッションの開始のページと考える材料](detail/mission-mode.md)）。次は [#806](https://github.com/devbasex/nd-factory/issues/806) の残りへ進む。全体の順は [実装の順](mission-mode.md#実装の順) と [実装の分け方](mission-work.md#実装の分け方) にある。チャットモードの Issue を優先し、空いた枠で流す。

設定の作業を会話で進める [ミッションシナリオ](mission-scenarios.md)（[#2116](https://github.com/devbasex/nd-factory/issues/2116)）の順と待つものは、その [作る順](mission-scenarios.md#作る順) にある。

### 手元の Chrome

セッションの AI が利用者の PC の Chrome を操作する [手元の Chrome](local-browser.md)（[#2125](https://github.com/devbasex/nd-factory/issues/2125)）の順と待つものは、その [作る順](local-browser.md#作る順) にある。どのマイルストーンも待たせない。

### 共有文書

[#842](https://github.com/devbasex/nd-factory/issues/842) の設計（[共有文書](shared-documents.md)）は、承認が済み、[実装の Issue](shared-documents.md#実装の-issue-の案) を [#860](https://github.com/devbasex/nd-factory/issues/860)・[#861](https://github.com/devbasex/nd-factory/issues/861)・[#862](https://github.com/devbasex/nd-factory/issues/862)・[#863](https://github.com/devbasex/nd-factory/issues/863)・[#864](https://github.com/devbasex/nd-factory/issues/864) に分けた。[置き場を決める所](detail/projects.md#共有文書の置き場)（#860）と [URL で読む所](detail/documents.md#共有文書)（#861）と [セッションのコンテナから出す所](detail/session-claude.md#共有文書を出す)（#862）と [開発コンテナから出す所](detail/dev-containers.md#開発コンテナから共有文書を出す)（#863）と [HTML を動かす所](detail/documents.md#共有文書の-html-を動かす)（#864）ができ、artifact の代わりに使い始められる。チャットモードの不具合の修正を優先し、空いたスロットで流す。

## 波の決まり

- 順番を付けるのは、先に出来ていないと作れない意味の依存があるときだけ。同じファイルを触ることは理由にしない。衝突はマージの直前に `ndf run` が解く
- 波ごとに `ndf run <番号>... --concurrency 5` を流し、終わりに `ndf run --report` を見る
- 04 から後の波は、03 が終わるときに決める

[#5]: https://github.com/devbasex/nd-factory/issues/5
[#6]: https://github.com/devbasex/nd-factory/issues/6
[#7]: https://github.com/devbasex/nd-factory/issues/7
[#8]: https://github.com/devbasex/nd-factory/issues/8
[#29]: https://github.com/devbasex/nd-factory/issues/29
[#59]: https://github.com/devbasex/nd-factory/issues/59
[#76]: https://github.com/devbasex/nd-factory/issues/76
[#87]: https://github.com/devbasex/nd-factory/issues/87
[#94]: https://github.com/devbasex/nd-factory/issues/94
[#119]: https://github.com/devbasex/nd-factory/issues/119
[#126]: https://github.com/devbasex/nd-factory/issues/126
[#144]: https://github.com/devbasex/nd-factory/issues/144
[#167]: https://github.com/devbasex/nd-factory/issues/167
[#170]: https://github.com/devbasex/nd-factory/issues/170
[#196]: https://github.com/devbasex/nd-factory/issues/196
[#237]: https://github.com/devbasex/nd-factory/issues/237
[#240]: https://github.com/devbasex/nd-factory/issues/240
[#255]: https://github.com/devbasex/nd-factory/issues/255
[#258]: https://github.com/devbasex/nd-factory/issues/258
[#259]: https://github.com/devbasex/nd-factory/issues/259
[#266]: https://github.com/devbasex/nd-factory/issues/266
[#285]: https://github.com/devbasex/nd-factory/issues/285
[#286]: https://github.com/devbasex/nd-factory/issues/286
[#287]: https://github.com/devbasex/nd-factory/issues/287
[#289]: https://github.com/devbasex/nd-factory/issues/289
[#290]: https://github.com/devbasex/nd-factory/issues/290
[#291]: https://github.com/devbasex/nd-factory/issues/291
[#293]: https://github.com/devbasex/nd-factory/issues/293
[#299]: https://github.com/devbasex/nd-factory/issues/299
[#360]: https://github.com/devbasex/nd-factory/issues/360
[#363]: https://github.com/devbasex/nd-factory/issues/363
[#375]: https://github.com/devbasex/nd-factory/issues/375
[#399]: https://github.com/devbasex/nd-factory/issues/399
[#400]: https://github.com/devbasex/nd-factory/issues/400
[#401]: https://github.com/devbasex/nd-factory/issues/401
[#402]: https://github.com/devbasex/nd-factory/issues/402
[#403]: https://github.com/devbasex/nd-factory/issues/403
[#439]: https://github.com/devbasex/nd-factory/issues/439
[#441]: https://github.com/devbasex/nd-factory/issues/441
[#445]: https://github.com/devbasex/nd-factory/issues/445
[#460]: https://github.com/devbasex/nd-factory/issues/460
[#461]: https://github.com/devbasex/nd-factory/issues/461
[#462]: https://github.com/devbasex/nd-factory/issues/462
[#493]: https://github.com/devbasex/nd-factory/issues/493
[#498]: https://github.com/devbasex/nd-factory/issues/498
[#507]: https://github.com/devbasex/nd-factory/issues/507
[#509]: https://github.com/devbasex/nd-factory/issues/509
[#510]: https://github.com/devbasex/nd-factory/issues/510
[#520]: https://github.com/devbasex/nd-factory/issues/520
[#521]: https://github.com/devbasex/nd-factory/issues/521
[#555]: https://github.com/devbasex/nd-factory/issues/555
[#556]: https://github.com/devbasex/nd-factory/issues/556
[#557]: https://github.com/devbasex/nd-factory/issues/557
[#564]: https://github.com/devbasex/nd-factory/issues/564
[#566]: https://github.com/devbasex/nd-factory/issues/566
[#572]: https://github.com/devbasex/nd-factory/issues/572
[#576]: https://github.com/devbasex/nd-factory/issues/576
[#612]: https://github.com/devbasex/nd-factory/issues/612
[#613]: https://github.com/devbasex/nd-factory/issues/613
[#614]: https://github.com/devbasex/nd-factory/issues/614
[#615]: https://github.com/devbasex/nd-factory/issues/615
[#616]: https://github.com/devbasex/nd-factory/issues/616
[#617]: https://github.com/devbasex/nd-factory/issues/617
[#618]: https://github.com/devbasex/nd-factory/issues/618
[#619]: https://github.com/devbasex/nd-factory/issues/619
[#620]: https://github.com/devbasex/nd-factory/issues/620
[#621]: https://github.com/devbasex/nd-factory/issues/621
[#622]: https://github.com/devbasex/nd-factory/issues/622
[#623]: https://github.com/devbasex/nd-factory/issues/623
[#624]: https://github.com/devbasex/nd-factory/issues/624
[#625]: https://github.com/devbasex/nd-factory/issues/625
[#626]: https://github.com/devbasex/nd-factory/issues/626
[#627]: https://github.com/devbasex/nd-factory/issues/627
[#628]: https://github.com/devbasex/nd-factory/issues/628
[#629]: https://github.com/devbasex/nd-factory/issues/629
[#630]: https://github.com/devbasex/nd-factory/issues/630
[#631]: https://github.com/devbasex/nd-factory/issues/631
[#632]: https://github.com/devbasex/nd-factory/issues/632
[PR #524]: https://github.com/devbasex/nd-factory/pull/524
