# 機能の画面: 16 本のルートの画面を、スキーマの正本から作るダミーデータで通しで操作できる（#28）

これまで、画面の基盤（画面マップ・共通の部品・端末のデータ・ダミーのクライアントを作った課題。[#12](https://github.com/devbasex/nd-factory/issues/12)）の上の 16 本のルートの多くは題と 5 つの状態だけを出す仮の画面で、画面が呼ぶ 76 の操作も形が決まっておらず、ダミーのサンプルが 1 件も無かった。この設計では、作る順の区切りごとに、次の 3 つを行う。(1) その区切りの画面が呼ぶ操作のアイテム（リクエストの本文の配列に入る 1 件）と結果の形を、スキーマの正本（`packages/contracts` の zod で書いた操作の定義。型・OpenAPI・MCP のツール・ダミーのサンプルはここから生成する）へ書く。(2) 生成したサンプルを返すダミーのクライアントを通して、機能の画面を作る。(3) 状態・手数・アクセシビリティを e2e で数える。あわせて、画面がルートごとに呼べる操作を型で絞ったクライアントだけを通して読み書きし、席の役割（チームの中での利用者の役割。持ち主 `owner` かメンバー `member`）をダミーのクエリパラメータ `role` で切り替えるようにする。採らなかった案は「決定の記録」に、比べた標準とライブラリは末尾の「外部の調査」にある。この文書で使う言葉と番号は「用語」の表にある。

省いた文書: 実行計画（課題 1・PR 1）
省いた文書: 並列の計画（レーン 1）

## 用語

この文書は、画面の基盤（#12）と全体の設計の文書が使う次の言葉と番号を、説明せずに使う。

| 言葉・番号 | 意味 | 定義のある所 |
| --- | --- | --- |
| スキーマの正本 | `packages/contracts/src/operations/*.ts` の zod で書いた操作の定義。アイテムと結果の形・理由のコード・見本を持ち、`npm run generate` が型・JSON Schema・OpenAPI・MCP のツール・ダミーのサンプルを作る | [contracts-and-core.md](../docs/specifications/contracts-and-core.md) |
| 枠 | どのルートでも出る画面の外側（ナビゲーション・待っている件数のバッジ・チームとプロジェクトの場所の切り替え）。`apps/web/src/ui/app-frame.tsx` が描く | [screen-foundation.md](../docs/specifications/screen-foundation.md)、[screens.md のナビゲーション](../docs/design/screens.md) |
| 枠のデータ・枠の操作 | 枠が出す件数と場所の一覧と、それを読む操作。枠の操作は、画面一覧の R2 と R16 の行にある `waiting_counts.get`・`organizers.list`・`teams.list`・`projects.list` の 4 つである | 下の「構成要素」 |
| 枠のクライアント | 枠の操作だけを受ける型に絞った操作のクライアント（決定 2） | 決定 2 |
| 端末のデータ | 画面の基盤（#12）が端末の IndexedDB に暗号化して持つデータ。次の 4 つがある | [screen-offline-data.md](../docs/specifications/screen-offline-data.md) |
| 写し | 端末のデータのうち、サーバーから受け取った読み出しの結果の写し。オフラインで読むときに出す | 同上 |
| 送る列 | 端末のデータのうち、オフラインでも確定してよい操作（キャッシュして送る操作）を、つながったときに送るまで並べておく列 | 同上 |
| 確定待ち | 端末のデータのうち、取り消せない操作をオフラインで押したときに置き、つながってからサーバーの今の状態と照らして確定する件 | 同上 |
| 操作の 3 つの区分 | 操作ごとの、オフラインでの扱い。キャッシュして送る・確定待ち・つながってから押すの 3 つ。`apps/web/src/offline/operation-classes.ts` が持つ | 同上 |
| 席の役割 | チームの席（チームに加わった利用者）ごとの役割。持ち主（`owner`）とメンバー（`member`）がある。メンバーに許されない操作は右の節にある | [api.md の席の役割ごとの操作](../docs/design/api.md#席の役割ごとの操作) |
| アイテム | 操作のリクエストの本文の配列に入る 1 件。取得・作成・更新・削除とも配列で受け渡す（MVV の Value 2） | [api.md](../docs/design/api.md) |
| R1〜R16 | 画面マップの 16 本のルートの番号（R1 サインイン・R2 オーガナイザー・R3 スプリントの一覧・R4 スプリントを始める・R5 スプリントの詳細・R6 承認の詳細・R7 問い・R8 プロジェクトの設定・R9 チーム・R10 プロジェクトを作る・R11 実行の場所・R12 使える量と費用・R13 操作の記録・R14 自分の設定・R15 会話・R16 承認待ちの一覧） | [screens.md の画面一覧](../docs/design/screens.md#画面一覧) |
| F1〜F25 | 全体の設計の機能の番号（F8 スプリントを始める・F12 承認と差し戻しなど） | [overview.md の機能一覧](../docs/design/overview.md#機能一覧) |
| I14 | 全体の設計の不変条件の 1 つ。画面で行える操作は同じ API の操作で行え、MCP のツールにもある。画面だけの操作を持たない | [overview.md の不変条件の表](../docs/design/overview.md) |
| Value の番号 | このリポジトリの MVV（バージョン 4）の判断の基準の番号。この文書が引くのは、Value 2 画面先行・Value 3 どこでも、つながらなくても使える・Value 4 AI からも人と同じく使える・Value 9 プロジェクトは割り当てられたチームにだけ見せる・Value 10 正しいデータ構造から作る・Value 11 責務の分かれた設計にする・Value 12 リファクタリングを続ける・Value 13 重複と冗長を作らない・Value 14 モダンな開発の手順で品質を確かめる・Value 15 車輪の再発明をしない | [.ndf/mvv.md](../.ndf/mvv.md) |
| 受け入れ条件・前提・S の番号 | 要求仕様（[issue-28-requirements.md](./issue-28-requirements.md)）の受け入れ条件・前提・起票者の推定の番号 | 要求仕様 |

操作を受け持つ課題（操作の定義の項目 `owner` が指す課題）は次のとおりである。

| 課題 | 内容 |
| --- | --- |
| [#4](https://github.com/devbasex/nd-factory/issues/4) | 利用者とチーム（サインイン・チームを作る・人を招く） |
| [#5](https://github.com/devbasex/nd-factory/issues/5) | プロジェクトとリポジトリ（作成・チームへの割り当て・リポジトリの登録） |
| [#6](https://github.com/devbasex/nd-factory/issues/6) | 実行（スプリントを始め、レーンが NDF の工程を回す） |
| [#7](https://github.com/devbasex/nd-factory/issues/7) | 手元のマシン（登録と、レーンを受けて動かす） |
| [#8](https://github.com/devbasex/nd-factory/issues/8) | 人の判断と知らせ（承認と問いへの答え・Web Push と Slack の通知） |
| [#10](https://github.com/devbasex/nd-factory/issues/10) | AI のオーガナイザー（プロジェクトに 1 つ動く AI と会話で指示する） |
| [#11](https://github.com/devbasex/nd-factory/issues/11) | 委任と MCP（AI のエージェントへの委任・MCP からの操作・操作の記録を読む） |
| [#29](https://github.com/devbasex/nd-factory/issues/29) | 使える量と費用（月の上限額でスプリントを止め、使った額を通貨で読む） |

## 今の姿

何が起きたか・目的・受け入れ条件は要求仕様（[issue-28-requirements.md](./issue-28-requirements.md)、正は [#28](https://github.com/devbasex/nd-factory/issues/28) の本文）にある。この文書は「どう解くか」と「なぜその解き方か」だけを書く。

```mermaid
graph TD
  OPS["スキーマの正本の操作の表<br/>90 の操作がすべて形の未定"] --> GEN["npm run generate"]
  GEN --> DUM["generated/dummy/<br/>index.json だけ（サンプル 0 件）"]
  CMP["起動の組み立て"] --> DC["ダミーのクライアント<br/>手で持つ仮の表示データ"]
  CMP --> FR["枠<br/>固定の件数と場所"]
  DC --> PH["仮の画面<br/>14 本のルート"]
  DUM -.-> DC
  FR -.-> PH
```

点線は、今はつながっておらず、この設計で結ぶ位置である。設計に要る今の構造は次のとおりである（画面の基盤の確定仕様は [screen-foundation.md](../docs/specifications/screen-foundation.md)）。

| 対象 | 今の状態 | 出所 |
| --- | --- | --- |
| 操作の形 | 操作の表の 90 の操作（利用者の入口 `user` から呼べるのは 77）は、どれもアイテムと結果が形の未定（`pendingShape`）で、受け持つ課題の番号（#4・#5・#6・#7・#8・#10・#11・#29。内容は「用語」の下の表）だけを持つ。このうち画面一覧の表が挙げる操作は 76 で、この 76 に形を書く | [contracts-and-core.md](../docs/specifications/contracts-and-core.md) の操作の表の節、`apps/web/src/routes/route-operations.generated.ts` |
| ダミーのサンプル | 形の未定の操作にはサンプルを作らないため、`packages/contracts/generated/dummy/` は `index.json` だけで、値はすべて `null` である。`createDummyTransport` はどの操作にも要求全体の 503 `unavailable` を返す | `packages/contracts/src/client.ts` |
| 画面のデータの受け取り | 仮の画面は、起動の組み立てが渡す `placeholder()` と固定の `frame`（`FrameData`）から表示データを受け、操作のクライアント（`createOperationClient`）を通っていない | `apps/web/src/app/compose.ts`・`App.tsx`・`src/dummy/dummy-client.ts` |
| ダミーのクエリパラメータ | `scenario` の 5 値と、`connection` の `offline`・`pending` を読む。`online` と席の役割の値は無い | 同上 |
| 資料の本文の部品 | Markdown のリンクは `https:` と画面マップの path を押せる形にする。オーガナイザーの答えに要る「画面のルートと `https://github.com/` の下だけ」の決まりは無い | `apps/web/src/ui/document-body.tsx`、[organizer.md の会話の項目](../docs/design/organizer.md#会話の項目) |
| 操作の対応の検査 | 画面一覧の表から作ったルートごとの操作の名前が、操作の表にあることを単体テストが見る。画面のコードが表に無い操作を呼んでも落ちない | `apps/web/test/route-table.test.ts` |
| e2e の計測 | 3 つの幅・手数とページの数・回線の絞り・押せる要素の大きさを数える仕組みがある。アクセシビリティの機械の検査は無い | `apps/web/e2e/support/measure.ts` |
| #28 に任されていること | 写しの種類の表は「操作のレスポンスの形は #28 が決めるまで未定」として、プロジェクトの ID を中身の `project_id` の項目から集める。端末のデータの確定仕様は「操作の形と読み出しの中身」を #28 と操作を持つ課題の範囲にしている | `apps/web/src/offline/snapshot-kinds.ts`、[screen-offline-data.md の対象範囲](../docs/specifications/screen-offline-data.md#対象範囲) |

## 文脈と制約

- 画面の振る舞い（画面一覧・画面ごとの項目・設定の各画面・手数の目標・ダミーデータで作り切る決まり）は [screens.md](../docs/design/screens.md) が決めている。この設計はそれを決め直さず、どのファイルと仕組みで実現するかだけを決める
- API の入出力は 1 つの画面に合わせず、機能（エンティティと操作）から起こす（MVV の Value 2）。結果の項目はデータの文書（[data.md](../docs/design/data.md)）のエンティティから、アイテムの項目は [api.md の入出力の変わり目](../docs/design/api.md#入出力の変わり目) と画面ごとの入力の項目から起こす
- アイテムの項目・型・理由のコードは、スキーマの正本の操作の定義だけに置く（[api.md の決定 56](../docs/design/api.md#決定-56-アイテムの形と理由のコードを-2-か所に持たないためスキーマの正本の操作の定義だけに置き全体の設計には決まりと受け持つ子を書く)）。設計書と翻訳のファイルに型や上限の値をコピーしない
- 画面にしか無い操作を作らない（I14）。画面が呼べるのは、画面一覧の表がそのルートに挙げる操作だけである
- ダミーは `vite` の mode `dummy` のときだけ読み込み、本番の成果物に入らないことを `scripts/check-dummy-free.ts` が検査する。この仕組みは変えない
- 写しの種類の表は、プロジェクトに属する結果から `project_id` の項目でプロジェクトの ID を集める。そのため、この設計で書くプロジェクトに属する操作の結果の形には `project_id` を持たせる
- 端末のデータ（写し・送る列・確定待ち・保留の件）と、操作の 3 つの区分（`apps/web/src/offline/operation-classes.ts`）は #12 のものをそのまま使う
- 1 つの子は 1 つのスプリントで閉じる大きさにする（要求の前提 2）。超えるときは、詳細設計が子を分け、課題の本文を直す
- 待ち時間は記録だけで合否に使わない（要求の前提 3）
- 例・テスト・見本には作り物の値だけを使う
- 要求の「未決」の 2 件のうち、枠の細部と、画面の基盤の続き（ログインの切り替え・`Retry-After` の公開・枠の細部。[#196](https://github.com/devbasex/nd-factory/issues/196)）との境目は詳細設計が決める

## 解き方の全体像

```mermaid
graph TD
  OPS["スキーマの正本の操作の表<br/>画面が呼ぶ 76 の操作に形"] --> GEN["生成したサンプル<br/>generated/dummy/"]
  GEN --> DT["ダミーの送信<br/>scenario・connection・role"]
  HT["本物の送信<br/>httpTransport"] --> OC["操作のクライアント<br/>createOperationClient"]
  DT --> OC
  OC --> RC["ルートごとのクライアント<br/>呼べる操作を型で絞る"]
  RC --> RW["読み出しと書き込み<br/>写し・送る列・確定待ち"]
  RW --> SC["機能の画面 16 本<br/>共通の部品・翻訳"]
  SC --> E2E["e2e<br/>状態・手数・アクセシビリティ"]
```

この設計どおりに実装を終えると、次の姿になる。

- 画面一覧の表が挙げる 76 の操作のアイテムと結果の形をスキーマの正本に書き、`npm run generate` が操作ごとのサンプル（正常 `normal`・空 `empty`・境目 `edge`・失敗 `failures`）を作るようにする。境目のサンプルは、形の上限と下限に寄せた値（長い文字列・上限の件数・省ける項目の有り無し）である。ダミーのクエリパラメータには境目を返す値を足さない（`scenario` の値は screens.md が決めた 5 つのまま）。境目のサンプルは画面の単体テスト（`apps/web/test/screens.test.tsx`）が読み込み、各画面が上の端と下の端の値でも項目を描けることを見る
- 起動の組み立ては、mode `dummy` では生成したサンプルを返す送信を、それ以外では `httpTransport` を選び、同じ操作のクライアントを画面へ渡す。画面はルートごとに呼べる操作を型で絞ったクライアントだけを使い、仮の画面と専用の表示データは無くなる
- 読み出しは写しを先に出して裏で読み直し、書き込みは操作の 3 つの区分に従って送る列・確定待ち・直の送信へ分ける。どのルートも `scenario`・`connection`・`role` のすべての値で描ける
- e2e は、16 本 × 3 幅 × 15 組（`scenario` の 5 値 × `connection` の 3 値）の描き分け、手数の目標の 11 行、アクセシビリティの機械の検査を数え、どれかが外れると落ちる

## 構成要素

この設計では、各要素が次の責務を持つ。「新設」と書いていない要素も、責務の列はこの設計で変えた後の姿である。

| 要素 | 置く場所 | 責務 |
| --- | --- | --- |
| 操作の形 | `packages/contracts/src/operations/*.ts`・`marks.ts` | 画面が呼ぶ 76 の操作の形の未定を、アイテムと結果の zod の形・理由のコード・見本（`examples`）に置き換える。受け持つ課題の番号（操作の定義の項目 `owner`）は変えない |
| 生成物 | `packages/contracts/generated/` | 操作の形から、JSON Schema・OpenAPI・MCP のツール・理由のコード・形の未定の一覧・操作ごとのダミーを作り直す |
| 起動の組み立て | `apps/web/src/app/compose.ts` | mode `dummy` では生成したサンプルを返す送信を、それ以外では `httpTransport` を選び、操作のクライアントを 1 つ作って渡す。`placeholder` と固定の `frame` を渡さなくなる |
| ルートごとのクライアント | `apps/web/src/app/operations.ts`（新設） | 操作のクライアントを、`ROUTE_OPERATIONS` のそのルートの操作の名前だけを受ける型に絞って画面へ渡す。枠には R2 と R16 の行にある枠の操作だけを渡す |
| 読み出し | `apps/web/src/screens/shared/read.ts`（新設） | 写しがあれば先に返し、クライアントで読み直した結果を、読み込み中・行あり・空・エラー・見つからない・オフラインのどれかに分けて返す。読めたものを写しの種類の表に従って端末の写しへ置く |
| 書き込み | `apps/web/src/screens/shared/write.ts`（新設） | 入力欄の値にルートの ID と、確定のときに 1 度だけ作る `idempotency_key` を足してアイテムを組む（決定 4）。操作の 3 つの区分に従い、キャッシュして送る操作は送る列へ、確定待ちの操作は確定待ちへ、つながってから押す操作はつながっているときだけクライアントで送る。409 などの理由のコードを文言のキーで返す |
| 入力の検査 | `apps/web/src/screens/shared/form.ts`（新設） | 入力欄の値を、操作のアイテムの zod の形から入力欄の項目だけを選んだ形で検査し、外れた項目ごとに文言のキーを返す（決定 4） |
| 機能の画面 | `apps/web/src/screens/*.tsx` | 16 本のルートの画面と、チームを作る・委任の発行・手元のマシンの登録・人を招くのダイアログ。仮の画面は消す |
| 枠のデータ | `apps/web/src/app/App.tsx`・`src/ui/app-frame.tsx` | ナビゲーションの件数と場所の一覧を、固定の `FrameData` ではなく枠の操作（`waiting_counts.get`・`organizers.list`・`teams.list`・`projects.list`）の読み出しから作る。`teams.list` の結果から今のチームの自分の席の役割（`my_role`）を取り、ルーターを通して R8〜R13 の画面へ渡す |
| ダミーのクライアント | `apps/web/src/dummy/dummy-client.ts` | 生成したサンプルの送信に、`slow` の待ち・`connection` の 3 値と、`role` による `teams.list`・`audit_records.list` の `normal` の 2 つの見本の選び分け（決定 5）を足す。行を絞ったり値を書き換えたりはしない。手で持つ仮の表示データは消す |
| 資料の本文 | `apps/web/src/ui/document-body.tsx` | リンクの行き先の決まりを引数で受ける。既定は画面のルートと `https://github.com/` の下だけを押せる形にする狭い方である |
| 翻訳 | `apps/web/src/i18n/ja.json`・`en.json` | 画面ごとの文言・空と誤りの見せ方・入力の外れ・409 の理由のキー |
| e2e | `apps/web/e2e/` | 描き分けの組・手数の目標・アクセシビリティ・席の役割・画面ごとの操作の e2e |

```mermaid
graph TD
  subgraph contracts["packages/contracts"]
    OPS["操作の形"] --> GEN["生成物"]
  end
  subgraph web["apps/web"]
    CMP["起動の組み立て"] --> RC["ルートごとのクライアント"]
    DUMMY["ダミーのクライアント"] --> CMP
    RC --> RW["読み出し・書き込み・入力の検査"]
    RW --> SC["機能の画面"]
    SC --> UI["共通の部品・翻訳"]
    RC --> FRAME["枠のデータ"]
    E2E["e2e"] -.-> SC
  end
  GEN --> DUMMY
  GEN --> RC
```

依存の向きは #12 のまま（`app/` → `screens/` → `ui/`・`i18n/`）である。`screens/shared/` は、`app/operations.ts` の型と `offline/` だけを読み、`app/` のほかのファイルは読まない。`dummy/` は起動の組み立ての動的な import だけが読む。

## 入出力のコントラクト

### 操作の形の決め方

決定 1 で書く形は、次の規則で起こす。項目ごとの型と上限は詳細設計が表にし、スキーマの正本に書く。

| 対象 | 規則 |
| --- | --- |
| 結果の項目 | data.md のエンティティの列から起こし、1 つの画面だけが使う組み立ての項目を足さない。日時は UTC の ISO 8601、金額は通貨つき、ID は [api.md の値の形](../docs/design/api.md#値の形) の `<種類のプレフィックス>_<UUIDv7>` にする |
| プロジェクトに属する結果 | `project_id` を持つ（写しの種類の表がこの項目でプロジェクトを集める） |
| 席の役割 | 自分の席の役割は、枠の操作 `teams.list` の結果の各チームに `my_role`（値は `owner`・`member`）として持つ。ほかの操作の結果には自分の役割を持たせない。R8〜R13 の画面一覧の表には `teams.get` が無いものもある（R8・R10〜R13）ため、枠が今のチームの `my_role` を読み、ルーターが画面へ渡す。画面はこの値で、メンバーに許されない操作を出すかを決める（[screens.md の決定 120](../docs/design/screens.md#決定-120-メンバーが押せない操作に迷わないためメンバーに許されない操作は画面から出さず読む項目は出す)）。`seats.list` の行の役割は各席の役割で、自分の役割の出所に使わない |
| アイテムの項目 | api.md の入出力の変わり目と、screens.md の画面ごとの入力の項目から起こす。入力の上限はアイテムの zod の形に持ち、画面と翻訳のファイルにコピーしない |
| 理由のコード | 設計の文書に名前のある理由（`credential_rotation_in_progress`・`project_transfer_in_progress`・`version_mismatch`・`already_linked` など）を、その操作の `reasons` に置く |
| 見本 | 生成の既定（`zod-schema-faker`）で足りない場面だけ `examples` に書く。「ダミーのクエリパラメータ」の節で `role` が効く 2 つの操作は、`normal` の見本を役割ごとに 2 つ（持ち主の見方とメンバーの見方）書く |

### ダミーのクエリパラメータ

この設計では、`connection=online` と `role` を足す。`scenario` の 5 値と `connection` の `offline`・`pending` は今のとおりである。読むのは `src/dummy/dummy-client.ts` の中だけで、画面のコードはクエリパラメータを読まない。

| クエリパラメータ | 値 | 振る舞い |
| --- | --- | --- |
| `scenario` | `normal`（既定）・`empty`・`error`・`notFound`・`slow` | 生成したサンプルの `normal`・`empty`・`failures`・404 `not_found` を返す。`slow` は 2 秒待ってから `normal` を返す。知らない値は `normal` |
| `connection` | `online` | 値を付けないときと同じ扱いにする。つながっているかは、ブラウザーのつながりに従って決める |
| `connection` | `offline` | つながっていないとして扱う |
| `connection` | `pending` | 確定待ちが 1 件ある状態にする |
| `role` | `owner`（既定）・`member` | 下の表の操作だけ、`normal` の 2 つの見本のうち値に合う方を返す。ほかの操作は値によらず同じ見本を返す。知らない値は `owner` |

`role` が効く操作は次の 2 つだけである。ダミーは見本を選ぶだけで、行を絞ったり値を書き換えたりしない。

| 操作 | `owner` で返す見本 | `member` で返す見本 | 画面での効き方 |
| --- | --- | --- | --- |
| `teams.list`（枠の操作） | どのチームも `my_role` が `owner` | どのチームも `my_role` が `member`。チームの数と並びは `owner` の見本と同じ | 枠が今のチームの `my_role` を画面へ渡し、R8〜R12 はメンバーに許されない操作を出さない。R10 はメンバーに案内の文を出す。R13 は主体の絞り込みを出さない |
| `audit_records.list` | 複数の主体（ほかの人とその委任を含む）の記録 | 自分と自分の委任の記録だけ | メンバーへ記録を絞るのはサーバーの側の認可で、画面は返った記録をそのまま出す。見本はその結果を写したもの |

次の結果は `role` で変えない。

- `seats.list`（R9 の席の一覧）の行は、各席の役割を持つが、絞らない。メンバーも全員の席を読む（screens.md の R9 の「メンバーには操作を出さず読むだけ」）
- `teams.get` など 1 件を返す読み出しと、ほかの一覧は、自分の役割を持たないので変えない
- 書き込みの操作の結果も変えない。メンバーが許されない操作を送る経路は画面に無いため、403 `role_insufficient` を `role` で作らない

### 本番の mode で API が未実装の操作

API は、ハンドラーの無い操作に要求全体の 503 `unavailable` を返す（現状。[contracts-and-core.md の dispatch の形の未定](../docs/specifications/contracts-and-core.md)）。この設計では、画面はほかの 5xx と同じく共通のエラーの表示と「もう一度」を出す。未実装を見分ける分岐を画面に持たない。

### 文言のキー

キーの並びは今の翻訳のファイル（`routes`・`state`・`errors.reason` など）に合わせる。

| 置く文言 | キーの形 |
| --- | --- |
| 画面ごとの項目・操作・空の状態 | `screens.<ルートの名前>.<項目>`（ルートの名前は今の `routes` のキー） |
| 入力の外れ | `fields.<操作の名前の . を _ にしたもの>.<項目>.<外れ方>`（外れ方は `required`・`tooLong`・`tooMany`・`invalid` など） |
| 理由のコード | 今の `errors.reason.<理由のコード>`。409 `credential_rotation_in_progress`・`project_transfer_in_progress` もここに置く |

キーの一覧と、入力の項目ごとの型・上限・外れたときのキーの表は、詳細設計（`issues/issue-28-design-detail.md`）が書く。

### 資料の本文のリンク

この設計では、呼ぶ所ごとに次の決まりを渡す。`app-or-github` は新しく足す決まりで、`app-or-https` は今の部品の振る舞いである。

| 呼ぶ所 | 行き先の決まり | 押せる形にするリンク |
| --- | --- | --- |
| オーガナイザーの答え（R15） | `app-or-github`（既定） | 解析した後の URL が画面マップのルートか、オリジンが `https://github.com` のもの |
| 承認資料・問いの本文（R6・R7） | `app-or-https` | 画面マップのルートと `https:` のもの（今の振る舞い） |

どちらの決まりも、Markdown の中の生の HTML と画像は HTML の要素として描かず、`javascript:` は押せる形にしない（今の部品のまま）。

## 処理の流れ

この設計では、書き込みを操作の 3 つの区分で分ける。この図は書き込みの分かれ方だけを描き、要素どうしの関係は「構成要素」の図にある。

```mermaid
graph TD
  P["画面で操作を押す"] --> V{"入力の検査<br/>アイテムの zod の形"}
  V -->|外れ| M["項目の文言を出し<br/>確定しない"]
  V -->|通る| K{"操作の区分"}
  K -->|キャッシュして送る| Q["送る列へ置き<br/>キャッシュ中のバッジ"]
  K -->|確定待ち| C{"つながっているか"}
  K -->|つながってから押す| O{"つながっているか"}
  C -->|いる| S["クライアントで送る"]
  C -->|いない| W["確定待ちに置く"]
  O -->|いる| S
  O -->|いない| N["「つながると使えます」<br/>押せない"]
  S --> R{"結果"}
  R -->|成功| D["結果を出し読み直す"]
  R -->|409 など| E["理由の文言を出し<br/>確定しない"]
```

この設計の読み出しは、写しがあれば写しを出したまま裏で読み直す。読み直した結果ごとの出し方は次のとおりで、[screens.md の画面ごとの項目](../docs/design/screens.md#画面ごとの項目) の共通の状態に従う。

| 読み直した結果 | 写し | 出す文 |
| --- | --- | --- |
| 行あり（`normal`。`slow` は待った後に同じ） | 読めた結果で置き換える（写しの種類の表に従って置く） | 読めた項目 |
| 空（`empty`） | 空の結果で置き換える（サーバーが正なので、前の行を残さない） | 空の状態（何が無いか・次にすること） |
| `error`（5xx・通信の失敗） | 残す | 写しを出したまま、上に「読み直せませんでした（時刻）」。写しが無ければエラーの表示と「もう一度」 |
| `notFound` | 消す | 「見つからないか、見る権限がありません」 |
| オフライン（つながっていないので読み直さない） | 残す | 画面一覧の「オフライン」の列が「読める」ルートは、オフラインの帯と写しを出す。写しが無ければ空の状態。「読めない」ルートは「つながると読めます」 |

## 非機能の実現方式

| 大項目 | 実現方式 |
| --- | --- |
| 性能・拡張性 | この設計では、手数の目標の e2e で `throttle`（`NETWORK_4G`）を掛け、`recordTiming` で `test-results/timings.json` へ記録する。合否には使わない |
| セキュリティ | この設計では、信頼しない本文は資料の本文の部品だけで描き、行き先の決まりを呼ぶ所ごとに渡す（既定は狭い方）。ダミーは本番の成果物に入らないことを今のビルドの検査が落とす。秘密の値は次の 2 つに分けて扱う |
| セキュリティ（秘密の値） | この設計では、`byok` のキーの値を、どの操作の結果の形にも持たない（`model_keys.create` の結果も含む。見本と生成物にも現れない）。委任の発行（`delegations.create`）と手元のマシンの登録（`machines.create`）の token だけを、`onceOnly` の項目として作ったときに 1 度だけ返す |
| システム環境 | e2e は Chromium の 3 つの幅（360・768・1280 px）で打つ（今の `playwright.config.ts`） |

## 決定の記録

### 決定 1: 画面が生成したサンプルで動けるよう、画面が呼ぶ 76 の操作のアイテムと結果の形を、この課題がスキーマの正本へ書く

- **質問**: 画面が呼ぶ操作がすべて形の未定で、生成されるサンプルが 0 件である。受け入れ条件 24（サンプルは生成したものだけ）を満たすために、だれが、いつ形を書くか
- **選んだ案**: この課題が、画面一覧の表が挙げる 76 の操作のアイテムと結果の形・理由のコード・見本を書き、形の未定を置き換える。起こし方は「操作の形の決め方」の規則に従う。受け持つ課題の番号（操作の定義の項目 `owner`）は変えず、ハンドラーと、API を作るときの項目の追加は受け持つ課題が持つ。要求の「影響」の表の「スキーマの正本の側へ足して生成物をコミットする」に当たる変更として行う
- 採らなかった案: 受け持つ課題（利用者とチームの [#4](https://github.com/devbasex/nd-factory/issues/4)・プロジェクトの [#5](https://github.com/devbasex/nd-factory/issues/5)・実行の [#6](https://github.com/devbasex/nd-factory/issues/6) など）が形を書くまで待つ（開発の計画では、機能の画面を作るこの課題を、#4・#5・#6 など形を受け持つ課題より先に置いている。形を書くまで待つと、この順が逆になる）
- 採らなかった案: 画面の側に表示用の型とサンプルを手で持つ（screens.md の決定 39 と受け入れ条件 24 に反し、API をつなぐときに画面のコードを直すことになる）
- **代償**: 受け持つ課題が API を作るときに形を直すなら、画面とサンプルも同じ変更で直す。生成物の OpenAPI・MCP のツール・JSON Schema の 76 の操作の形が、未定（`{"not": {}}`）から具体の形に変わる。形を書く分、この課題が大きくなる
- 根拠: Value 2・Value 13（MVV バージョン 4）

### 決定 2: 画面にしか無い操作を型の検査で止めるため、画面はルートごとに呼べる操作を絞ったクライアントだけを通して呼ぶ

- **質問**: 受け入れ条件 26 の「画面一覧に無い操作を画面が呼ぶと落ちる」を、どの検査で縛るか
- **選んだ案**: `createOperationClient` が作るクライアントを、`ROUTE_OPERATIONS` のそのルートの操作の名前だけを受ける型（`RouteClient<R>`）に絞り、ルーターがルートごとに画面へ渡す。表に無い操作の名前を書くと `npm run check` の型検査が落ちる。単体テストは、F1〜F20・F24・F25 のそれぞれが 1 つ以上のルートの操作に対応することと、型の絞りが表の外の名前を拒むことを見る
- 採らなかった案: 画面のコードを文字列で検索し、呼ぶ操作の名前を集めて表と突き合わせる（名前を変数で渡す呼び出しを取り逃がす）
- 採らなかった案: e2e で呼んだ操作を記録して表と突き合わせる（e2e が通らなかった分岐の呼び出しを見逃す）
- **代償**: どのルートでも呼ぶ枠の操作のために、ルートごとのクライアントとは別に「枠のクライアント」を持つ。枠のクライアントは、用語の表の枠の操作（R2 と R16 の行にある `waiting_counts.get`・`organizers.list`・`teams.list`・`projects.list` の 4 つ）だけを受ける。R2 と R16 の行にあるほかの操作（書き込みを含む）は、枠のクライアントからは呼べない
- 根拠: Value 4・Value 11（MVV バージョン 4）

### 決定 3: 同じ中身を 2 か所に持たないため、データの読み出しにライブラリを使わず、#12 の端末のキャッシュの上に小さな読み出しの関数を置く

- **質問**: 画面のデータの読み出し（写しを先に出す・読み直す・状態に分ける）を、データ取得のライブラリで行うか、#12 の端末のデータの上に書くか
- **選んだ案**: `screens/shared/read.ts` に、写しを先に返し、クライアントで読み直し、結果を 5 つの状態とオフラインに分ける関数を置く。保存先は #12 の暗号化した写しだけにする
- 採らなかった案: TanStack Query（LIB2）を使う。TanStack Query はメモリのキャッシュと永続化の保存先を自分で持つため、#12 の暗号化した写しと同じ中身が 2 か所になる。操作の 3 つの区分と確定待ちは、#12 の送る列と確定待ちが既に受け持っている
- 採らなかった案: SWR（LIB3）を使う（同じ理由で、キャッシュが 2 か所になる）
- **代償**: 同じ要求をまとめる・読み直しを中止するといった処理を自前で書き、テストする
- 作り方: 自前で作る
- 比べた候補: LIB2 / LIB3
- 根拠: Value 10・Value 3（MVV バージョン 4）

### 決定 4: 入力の上限を 2 か所に持たないため、入力欄の検査を操作のアイテムの zod の形で行い、外れた項目を文言のキーへ当てる

- **質問**: 設定の各画面とダイアログの入力の検査（必須・型・上限）を、フォームのライブラリで書くか、操作のアイテムの形で行うか
- **選んだ案**: 確定の前に、入力の値を操作のアイテムの zod の形で検査し、外れた項目と外れ方を `fields.<操作>.<項目>.<外れ方>` のキーへ当てる。フォームの状態は React 19 のフォームの仕組みで持ち、依存を足さない
- **入力欄に無い項目の扱い**: アイテムには、利用者が打たない項目がある。冪等キーの `idempotency_key`（api.md の冪等キーの節が、作る操作と外へ働きかける操作に必ず持たせる）、ルートから決まる ID（`project_id` など）、送り直しで同じでなければならない値である。アイテムは `strictObject` で書く（今の行の形と同じく、知らない項目を拒む）ので、入力欄の値だけをそのまま掛けると、これらの項目がいつも `required` で外れて確定できない。そこで次のようにする
  - 入力の検査（`form.ts`）は、アイテムの形から入力欄の項目だけを `pick` した形で掛ける。入力欄に無い項目は検査で外れず、文言のキーの当て先にもならない
  - 書き込み（`write.ts`）は、検査が通った後の確定のときに、ルートの ID と `idempotency_key` を足してアイテムを組み、完全なアイテムの形で検査し直す。ここで外れたら画面の誤りなので、項目の文言ではなく共通のエラーを出す
  - `idempotency_key` は確定のときに 1 度だけ作る（UUID）。送る列・確定待ちに置いた件と一緒に持ち、送り直しでも作り直さない
- 採らなかった案: react-hook-form（LIB4）と zod の resolver を使う（入力欄は画面ごとに数個で、確定は送る列と確定待ちへ渡すため、フォームの状態の管理の利点より依存を 2 つ足す費用が大きい）
- **代償**: 外れた項目へのフォーカスの移しと、エラーの文の読み上げを自前で書く
- 作り方: 自前で作る
- 比べた候補: LIB4
- 根拠: Value 13・Value 15（MVV バージョン 4）

### 決定 5: 席の役割ごとの見え方を URL で再現できるよう、ダミーにクエリパラメータ `role` を足し、生成したサンプルから役割の合う見本を選ぶ

- **質問**: 受け入れ条件 17 の持ち主とメンバーの見え方を、ダミーでどう切り替えるか
- **選んだ案**: ダミーのクライアントが `role`（`owner`・`member`）を読み、「ダミーのクエリパラメータ」の節の表にある 2 つの操作（`teams.list`・`audit_records.list`）だけ、`normal` の 2 つの見本のうち値に合う方を返す。見本はスキーマの正本にあり、ダミーは選ぶだけで値を作らず、行も絞らない。`seats.list` のように各行が他人の役割を持つ結果は変えない。画面は枠が渡す今のチームの `my_role` で出し分け、クエリパラメータを読まない
- 採らなかった案: 画面がクエリパラメータを直に読む（本番の画面のコードにダミーの分岐が入り、「クエリパラメータを読むのはダミーだけ」という基盤の決まりに反する）
- 採らなかった案: 役割ごとにダミーの別のビルドを作る（e2e の配信物が、今の本番の mode とダミーの mode の 2 組から、本番・ダミーの持ち主・ダミーのメンバーの 3 組に増え、ビルドの時間が延びる）
- 採らなかった案: 役割の項目を持つ行を、`role` の値で絞る（`seats.list` の席の一覧がメンバーの行だけになり、メンバーも全員の席を読むという正しい見え方と違ってしまう）
- **代償**: 見本を選ぶ処理がダミーに入り、`teams.list` と `audit_records.list` の `normal` の見本を役割ごとに 2 つ書く
- 根拠: Value 2（MVV バージョン 4）

### 決定 6: 信頼しない本文から外へ移らせないため、資料の本文の部品に行き先の決まりを引数で渡し、既定を狭い方にする

- **質問**: オーガナイザーの答えの「画面のルートと `https://github.com/` の下だけを押せる形にする」決まりを、今の部品（`https:` を押せる形にする）とどう両立させるか
- **選んだ案**: 部品にリンクの行き先の決まり（`app-or-github`・`app-or-https`）を引数で渡す。既定は `app-or-github` で、承認資料と問いの本文だけが `app-or-https` を渡す。構文木の変換は 1 か所のまま
- 採らなかった案: すべての本文を `app-or-github` にする（承認資料の検査の結果など、GitHub の外の `https:` のリンクが押せなくなり、今の承認資料の振る舞いが変わる）
- 採らなかった案: オーガナイザーの答えの部品を別に作る（Markdown の構文木の変換が 2 か所になる）
- **代償**: 呼ぶ所が決まりを渡し忘れると狭い方になり、承認資料のリンクが押せなくなる。R6・R7 の e2e がリンクを押せることを見る
- 根拠: Value 13・Value 9（MVV バージョン 4）

### 決定 7: 子を分けるときの切れ目になるよう、作る順の 7 つの区切りごとに、その区切りの画面が呼ぶ操作の形・画面・e2e を揃えて入れる

- **質問**: 76 の操作の形と 16 本の画面を、どの順で入れるか
- **選んだ案**: 要求の作る順の区切りごとに、その区切りが初めて呼ぶ操作の形と、画面と、その区切りの e2e を 1 つの単位で入れる。区切りは、枠とナビゲーションと場所の切り替え → オーガナイザーの一覧と会話・承認待ちの一覧 → 承認の詳細・問い → スプリントの詳細・一覧 → スプリントを始める → 自分の設定 → チームとプロジェクトの画面の 7 つである。仮の画面は、区切りの画面が置き換えたルートから順に外し、最後の区切りで消す
- 採らなかった案: 76 の操作の形を先にすべて書き、その後に画面を作る（画面で使わない項目が混じっても気づけず、前提 2 で子を分けるときに形と画面が別の子に分かれる）
- **代償**: 区切りの途中では、仮の画面と機能の画面が同じビルドに混じる。描き分けの e2e は、どちらの画面でも 5 つの状態を出すことを見る
- 根拠: Value 2・Value 12（MVV バージョン 4）

### 決定 8: 720 の組を 1 つの CI のジョブに収めるため、描き分けの e2e を 1 本のルートと 1 つの幅ごとのテストにまとめる

- **質問**: 16 本 × 3 幅 × 15 組（720）の描き分けと、アクセシビリティの検査 240 回を、どの単位のテストで打つか
- **選んだ案**: 1 本のルートと 1 つの幅ごとに 1 つのテスト（48 本）にし、同じページで 15 の組の URL を順に開く。アクセシビリティの検査は、同じテストの中で `connection` を付けない `scenario` の 5 値の描画に掛ける。テストの列は `ROUTES` から作り、手で並べない
- 採らなかった案: 組ごとに 1 つのテストにする（ページの作り直しが 720 回になり、CI の時間が延びる）
- 採らなかった案: 組を間引く（受け入れ条件 1 がすべての組を求める）
- **代償**: 1 つのテストが落ちると、同じルートと幅の残りの組の結果が出ない。落ちた組の URL を失敗の文に出す
- 根拠: Value 14（MVV バージョン 4）

### 決定 9: 基盤の確定仕様と今のコードを食い違わせないため、基盤のコードを直す箇所をこの課題の実装に含める（要求の前提 1 と違う進め方で、設計承認ゲートの判断が要る）

- **質問**: 機能の画面が要る基盤の直し（ダミーのクエリパラメータ・資料の本文の行き先・枠のデータの出所・仮の画面の削除）を、先に基盤の確定仕様を直す Pull Request で出すか、この課題の実装に含めるか
- **要求との食い違い**: 要求の前提 1 と境界の「確認してから行う」の行は、基盤に足りないものが見つかったときは、基盤の確定仕様を直す Pull Request を先に出すと定めている。この決定は、その進め方を採らない
- **選んだ案**: この課題の実装に含める。どの直しも、screens.md と organizer.md に既にある決まり（`connection=online`・オーガナイザーの答えのリンク・仮の画面の削除）か、要求がこの課題に任せた事柄（`role`。要求の起票者の推定 S8）の実装で、基盤の決まりを新しく決め直すものではないからである。基盤の確定仕様（`screen-foundation.md`）は、実装の後に確定仕様を今の振る舞いに合わせて直す工程で直す
- **承認ゲートで判断を頼むこと**: この進め方を、前提 1 の「確認」に当たるものとして承認するかを、設計承認ゲートで承認する人に判断してもらう。承認されたら、課題 #28 の本文の前提 1 と境界の行をこの決定に合わせて直す（本文は課題の持ち主が直す）。承認されなければ、前提 1 のとおり、下の「基盤のコード」の表の 4 つを、基盤の確定仕様を直す Pull Request で先に出す。その Pull Request のマージを待つのは、表の 4 つに依存する画面とテストだけとする。操作の形（決定 1）と、表の 4 つを使わない画面など、依存しない作業は並べて進める
- 採らなかった案: 基盤の確定仕様を直す Pull Request を先に出す（確定仕様が実装より先に変わり、マージから実装までの間、今のコードと食い違う）
- **代償**: 要求の前提 1 と違う進め方を採るため、承認ゲートでの判断が要る。設計承認ゲートで、基盤のコードを直す箇所（「影響と危険」の表）を承認する人が一緒に見る
- 根拠: Value 13（MVV バージョン 4）

## 影響と危険

- **働く範囲**: このリポジトリの `apps/web/` と `packages/contracts/` だけ。API のハンドラー・インフラ・データのテーブルは変えない
- **プロジェクトごとに違うもの**: 無し。ダミーと見本は作り物の値だけを使い、設定のファイルも引数も足さない
- **当たるモード**: 無し（nd-factory の画面と形の変更で、NDF の工程のモードの扱いを変えない）

| 危険 | 扱い |
| --- | --- |
| 要求の「影響」の表は公開インタフェースを「変わらない」としているが、決定 1 で 76 の操作の形が決まり、生成物の OpenAPI・MCP のツールの形が変わる | HTTP のルート・操作の名前・フラグ（`human_only` など）は変えない。要求の同じ行の「スキーマの正本の側へ足して生成物をコミットする」に当たる変更として、設計承認ゲートで承認する人が見る |
| api.md の決定 56 は、形を受け持つ課題が書くとしている。決定 1 では、画面が呼ぶ操作の最初の形をこの課題が書く | 受け持つ課題の番号は変えず、ハンドラーと項目の追加はその課題が持つ。全体の設計の文書は変えない |
| 形の 76 件と画面の 16 本で、1 つのスプリントに収まらないおそれがある | 詳細設計が前提 2 のとおり見積もり、超えるなら決定 7 の区切りで子を分けて課題の本文を直す |
| 基盤のコードを直す（`dummy-client.ts`・`document-body.tsx`・`app-frame.tsx`・`App.tsx`・`compose.ts`） | 決定 9 のとおりこの課題の実装に含める。変える中身は下の表 |
| 決定 9 は、要求の前提 1 と境界の行（基盤の確定仕様を直す Pull Request を先に出す）と違う進め方を採る。承認なしに進めると、要求の境界に反する順で作ることになる | 設計承認ゲートで、承認する人にこの進め方を承認するかの判断を頼む（決定 9）。承認されたら課題 #28 の本文の前提 1 と境界の行を直し、承認されなければ基盤の確定仕様の Pull Request を先に出す |
| 同じファイルを触る別の課題: 画面の基盤の続き（枠の細部・ログインの切り替え。[#196](https://github.com/devbasex/nd-factory/issues/196)）・利用者とチーム（サインインと R14 の API。[#4](https://github.com/devbasex/nd-factory/issues/4)） | 枠の細部の境目は詳細設計が決める。#4 が R14 の API をつなぐときは、ルートごとのクライアントを通すので画面のコードを変えない |
| 描き分けの e2e が CI の時間を延ばす | 決定 8 のとおりまとめ、実装の Pull Request の CI の e2e のジョブで時間を測る。上限を超えるなら `--shard` で分ける（「未確認のまま残ること」） |

| 基盤のコード | 変える中身 | 出所 |
| --- | --- | --- |
| ダミーのクエリパラメータ | `connection=online` と `role` を足す | screens.md のダミーデータで作り切る段・要求の起票者の推定 S6・S8 |
| 資料の本文 | リンクの行き先の決まりを引数にし、既定を狭い方にする | organizer.md の会話の項目 |
| 枠のデータ | 固定の `FrameData` を、枠の操作の読み出しに替える | screens.md のナビゲーション |
| 仮の画面 | 専用の表示データ（`PlaceholderData`・`DUMMY_ACTIONS`）と一緒に消す | screens.md のダミーデータで作り切る段 |

## テスト設計

| 受け入れ条件・不変条件 | どの振る舞いで縛るか | どう壊したら落ちるべきか |
| --- | --- | --- |
| 1 | 16 本 × 3 幅 × 15 組で、`scenario` ごとに項目・空の状態・エラーと「もう一度」・「見つからないか、見る権限がありません」・読み込み中の後の項目が出る | あるルートの画面が `empty` で項目を出す、`slow` で読み込み中を出さない |
| 2 | 「読める」ルートは `connection=offline` で写しを出し、「読めない」ルートは「つながると読めます」か「つながると使えます」を出す。操作の区分ごとに送る列・確定待ち・押せないに分かれる | 確定待ちの操作がオフラインで確定する、読めないルートが写しを出す |
| 3・4・5・6 | R2 の並び（止まったものが上・終わったものを畳む）と空の状態、会話の入力欄の出し分け、送った項目のキャッシュ中のバッジと取り下げ、項目の種類ごとの出し方。答えの Markdown の `<script>`・生の HTML・画像・`javascript:`・許さない URL が HTML の要素やリンクにならない | 止まったものが下に出る、立てた人でない人に入力欄が出る、`https://example.com/` へのリンクが押せる形になる |
| 7・8 | R16 の節の順と、人を待つものの古い順、行を押すと移って既読になる。読めなかったプロジェクトの数だけを出し、名前を出さない | 新しい順に並ぶ、読めなかったプロジェクトの名前が出る |
| 9・10・11 | R3 の行とリンク、R4 の 0 件・21 件・上限・候補 0 件の文言と「始める」の不可、R5 の 50 件の読み足しと取り消すの確認・オフラインの確定待ち | 21 件で確定する、上限で「始める」が押せる、確認なしで取り消す |
| 12・13・14・15 | R6 の承認は確認なしの 1 手で要約値の先頭 8 文字を出し、差し戻しは理由が空なら確定しない。起票の依頼の項目と 2 つの答え。答え済み・待っていない・409・確定待ちの出し方。R7 の選択肢と「推し」、前もって選ばない | 承認で確認のダイアログが出る、理由が空で差し戻す、選択肢を前もって選ぶ |
| 16 | R14 の確認のダイアログで「つなぐ」を押したときだけ結ぶ、最後の 1 つに「外す」が無い、委任の token を 1 度だけ出す | 「やめる」で結ぶ、閉じた後に token が残る |
| 17 | `role=member`（`teams.list` の `my_role` が `member` の見本）で、R8〜R12 の許されない操作が出ず、読む項目（R9 の全員の席を含む）は出る。R13 は `audit_records.list` のメンバーの見本の記録だけを出し、主体の絞り込みが無い | メンバーに「外す」が出る、メンバーに主体の絞り込みが出る |
| 18 | R11 にキーの値が出ない、R12 で上限額を使った額より小さくすると確認のダイアログの文言が出る、R13 に秘密と個人情報の値が出ない | キーの値を描く、確認なしで保存する |
| 19 | 入力の項目ごとに、上限を 1 つ超える値か必須の欄を空にすると確定せず、その項目の文言を出す（単体テストでアイテムの形からの当て、e2e で画面の振る舞い） | 上限を超えた値で確定する、別の項目の文言が出る |
| 20 | R4 と R8 で 409 `credential_rotation_in_progress`、R8 で `project_transfer_in_progress` を受けると理由の文言を出して確定しない | 409 で確定の表示を出す、`errors.reason.unknown` の文言を出す |
| 21 | `ja` と `en` のキーの集合が一致し、画面のコードに文言の直書きが無い | 片方の言語にだけキーを足す |
| 22 | 手数の目標の 11 行を `countActions` で数える。通知と Slack は開く画面の URL を始まりに置く | 承認に確認のダイアログを足して 3 手にする |
| 23 | 16 本 × 3 幅 × `scenario` の 5 値で、WCAG 2.2 AA のタグの当たりが 0 件。押せる要素が 44 px 未満だと落ちる | ボタンからラベルを外す、ボタンの高さを 40 px にする |
| 24 | ダミーの値は生成したサンプルだけから来て、`npm run generate:check` が通る。画面とダミーにサンプルの値の直書きが無い | 画面のコードに作り物の ID を直に書く、形を変えて生成物を作り直さない |
| 25 | 本番の成果物にダミーのモジュールと目印の文字列が無い（今のビルドの検査） | 画面のコードからダミーを静的に import する |
| 26・I14 | 型の絞りが表の外の操作の名前を拒む。F1〜F20・F24・F25 がそれぞれ 1 つ以上のルートの操作に対応する | 画面で表に無い操作を呼ぶ、ある機能の操作を表から消す |
| 27 | `placeholder.tsx` と専用の表示データが無く、16 本のルートが機能の画面を出す | 仮の画面を 1 本残す |
| 28 | 見本と生成物の値が作り物だけで、CI の漏れの検査が当たらない | 見本に実在の形のメールを書く |
| 29 | 詳細設計が全体の設計のモデル・境界・入出力・状態の保存先・権限を決め直していないことを、設計レビューで見る | — |

## 設計の結果

| 課題 | 扱い | 統合先 | 触るファイル |
| --- | --- | --- | --- |
| #28 | 実装する | — | `packages/contracts/src/operations/marks.ts`、`packages/contracts/src/operations/users.ts`、`packages/contracts/src/operations/teams.ts`、`packages/contracts/src/operations/projects.ts`、`packages/contracts/src/operations/sprints.ts`、`packages/contracts/src/operations/decisions.ts`、`packages/contracts/src/operations/notices.ts`、`packages/contracts/src/operations/delegations.ts`、`packages/contracts/src/operations/execution.ts`、`packages/contracts/src/operations/machines.ts`、`packages/contracts/src/operations/usage.ts`、`packages/contracts/src/operations/organizers.ts`、`packages/contracts/generated/operations.schema.json`、`packages/contracts/generated/openapi.json`、`packages/contracts/generated/mcp-tools.json`、`packages/contracts/generated/reasons.json`、`packages/contracts/generated/pending.json`、`packages/contracts/generated/dummy/`（操作ごとのサンプルと index.json）、`packages/contracts/test/screen-operations.test.ts`（新設）、`apps/web/package.json`、`package-lock.json`、`apps/web/src/app/operations.ts`（新設）、`apps/web/src/app/compose.ts`、`apps/web/src/app/App.tsx`、`apps/web/src/routes/router.tsx`、`apps/web/src/screens/shared/read.ts`（新設）、`apps/web/src/screens/shared/write.ts`（新設）、`apps/web/src/screens/shared/form.ts`（新設）、`apps/web/src/screens/placeholder.tsx`（削除）、`apps/web/src/screens/signin.tsx`、`apps/web/src/screens/me.tsx`、`apps/web/src/screens/organizers.tsx`（新設）、`apps/web/src/screens/organizer-chat.tsx`（新設）、`apps/web/src/screens/approvals.tsx`（新設）、`apps/web/src/screens/approval-detail.tsx`（新設）、`apps/web/src/screens/question.tsx`（新設）、`apps/web/src/screens/sprints.tsx`（新設）、`apps/web/src/screens/sprint-start.tsx`（新設）、`apps/web/src/screens/sprint-detail.tsx`（新設）、`apps/web/src/screens/project-settings.tsx`（新設）、`apps/web/src/screens/team.tsx`（新設）、`apps/web/src/screens/project-new.tsx`（新設）、`apps/web/src/screens/execution.tsx`（新設）、`apps/web/src/screens/usage.tsx`（新設）、`apps/web/src/screens/audit.tsx`（新設）、`apps/web/src/ui/document-body.tsx`、`apps/web/src/ui/app-frame.tsx`、`apps/web/src/dummy/dummy-client.ts`、`apps/web/src/dummy/device.ts`、`apps/web/src/i18n/ja.json`、`apps/web/src/i18n/en.json`、`apps/web/test/route-client.test.ts`（新設）、`apps/web/test/read.test.tsx`（新設）、`apps/web/test/write.test.ts`（新設）、`apps/web/test/form.test.ts`（新設）、`apps/web/test/screens.test.tsx`、`apps/web/test/dummy-client.test.ts`、`apps/web/test/ui.test.tsx`、`apps/web/e2e/matrix.spec.ts`（新設）、`apps/web/e2e/a11y.spec.ts`（新設）、`apps/web/e2e/roles.spec.ts`（新設）、`apps/web/e2e/organizers.spec.ts`（新設）、`apps/web/e2e/approvals.spec.ts`（新設）、`apps/web/e2e/sprints.spec.ts`（新設）、`apps/web/e2e/settings.spec.ts`（新設）、`apps/web/e2e/budget.spec.ts`、`apps/web/e2e/dummy.spec.ts` |

## 未確認のまま残ること

| 項目 | 内容 |
| --- | --- |
| 描き分けとアクセシビリティの e2e の時間 | 48 本のテストで 720 の組と 240 回の検査を打つ時間は、まだ測っていない。このリポジトリはテストを CI に寄せる（`.ndf/project.json` の `test.ci.only`）ため、手元では測らない。実装の Pull Request の CI の e2e のジョブで測り、ジョブのログと `test-results/timings.json` に残す。ジョブの上限を超えるなら、LIB5 の `--shard` で e2e のジョブを分ける |
| 1 つのスプリントに収まるか | 76 の操作の形と 16 本の画面の量は、詳細設計で関数とファイルを数えると分かる。収まらなければ、決定 7 の区切りで子を分ける |

## 外部の調査

| 種類 | 調べるか | 理由 |
| --- | --- | --- |
| 標準・仕様 | 調べる | 受け入れ条件 23 のアクセシビリティの機械の検査が、WCAG 2.2 AA を基準にしている |
| 主要な製品 | 調べない | 画面の形・手数・ナビゲーションは、screens.md の外部の調査（主要な製品）と決定 20〜27 で比べてあり、この課題はそれを決め直さない |
| ライブラリとサービス | 調べる | アクセシビリティの検査のエンジン、データの読み出し、フォームの検査、e2e の分け方を自前で作るかを決める |

### 標準・仕様

| # | 標準・仕様 | 何を定めているか | 設計への反映 | 出典 |
| --- | --- | --- | --- | --- |
| STD1 | WCAG 2.2（W3C 勧告、2024-12-12） | AA の達成基準。2.5.8 Target Size (Minimum) は押せる要素を 24 × 24 CSS px 以上にする | 機械の検査は WCAG 2.2 AA のタグで掛ける。押せる要素の 44 px は screens.md の決定 25 が AA より厳しく決めた値で、今の `smallTargets` が数える | https://www.w3.org/TR/WCAG22/ （2026-11-28） |

### ライブラリとサービス

| # | 候補 | バージョン | ライセンス | 最後のリリースの日付 | 終了のアナウンス | 要件を満たすか | 出典 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| LIB1 | `@axe-core/playwright`（axe-core） | 4.14.1 | MPL-2.0 | 2026-11-24 | 無し | 満たす。axe-core のタグ `wcag22aa` が WCAG 2.2 AA の規則を選ぶ。Playwright のページに掛けられ、開発の依存だけに入る。受け入れ条件 23 の検査に採る | `npm view @axe-core/playwright`、https://raw.githubusercontent.com/dequelabs/axe-core/develop/doc/API.md （2026-11-28） |
| LIB2 | `@tanstack/react-query` | 5.108.4 | MIT | 2026-11-23 | 無し | 満たさない。ネットワークのモードで読み出しを止められるが、永続化はメモリのキャッシュを別の保存先へ置く形で、#12 の暗号化した写しと中身が 2 か所になる（決定 3） | `npm view @tanstack/react-query`、https://raw.githubusercontent.com/TanStack/query/main/docs/framework/react/guides/network-mode.md 、同 plugins/persistQueryClient.md （2026-11-28） |
| LIB3 | `swr` | 2.5.1 | MIT | 2026-08-12 | 無し | 満たさない。LIB2 と同じく自前のキャッシュを持つ（決定 3） | `npm view swr`（2026-11-28） |
| LIB4 | `react-hook-form` | 7.92.0 | MIT | 2026-11-11 | 無し | 満たすが採らない。`resolver` で zod の形を検査に使えるが、resolver の包みと合わせて依存が 2 つ増える（決定 4） | `npm view react-hook-form`、https://raw.githubusercontent.com/react-hook-form/documentation/master/src/content/docs/useform.mdx （2026-11-28） |
| LIB5 | `@playwright/test`（今の依存） | 1.65.1 | Apache-2.0 | 2026-11-13 | 無し | 満たす。`--shard=x/y` でテストを複数のジョブに分けられる。今は分けず、時間を測ってから使う（決定 8） | `npm view @playwright/test`、https://raw.githubusercontent.com/microsoft/playwright/main/docs/src/test-sharding-js.md （2026-11-28） |

### 確認できなかったこと

| 対象 | 試した手段 | 結果と理由 |
| --- | --- | --- |
| Playwright の分割の説明（公式サイト） | https://playwright.dev/docs/test-sharding | 本文がスクリプトで描かれ、取得した HTML に説明が無かった。同じ文書の原文（GitHub の docs/src）で代えた |

調べた量: 候補 6 件・取得の試み 26 回。
