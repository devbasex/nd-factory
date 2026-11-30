# #28: 16 本のルートの機能の画面を、スキーマの正本から作るダミーデータで通しで操作できる

受け入れ条件のハッシュ値: #28=1f4833e5b101

## 関連リンク

- 要求仕様: [issue-28-requirements.md](./issue-28-requirements.md)（正は [#28](https://github.com/devbasex/nd-factory/issues/28) の本文）。受け入れ条件は番号で指す
- 設計書: [issue-28-design.md](./issue-28-design.md)、詳細設計書: [issue-28-design-detail.md](./issue-28-design-detail.md)
- モード: `standard`（この工程に渡されたモード。変更の種類は要求仕様の「新規作成」なので、設計書と実装計画を省かない）

## 修正対象

詳細設計書の「地図」から引き写す。関数ごとの仕様は、詳細設計書の構成要素ごとの節にある。テストのファイルは、各節の「単体テストの観点」と、設計書の「設計の結果」の触るファイルにある。

| ファイル | 変える中身 |
| --- | --- |
| `packages/contracts/src/operation.ts` | 操作の定義に入力欄の形（`fields`）・書いた後の反映先（`after`）・役割別と書いた後とプロジェクト別の見本を足す。`itemWith`・`keepsAccessReason` を新設する |
| `packages/contracts/src/reasons.ts` | 理由のコードに「権限の喪失を示さない」印（`keepsAccess`）を持たせる |
| `packages/contracts/src/client.ts` | ダミーの送り手が、見本の選び方を呼び手から受ける（`createDummyTransport` を変え、`pickDummy` を新設） |
| `packages/contracts/src/operations/marks.ts` | 行の作り手（`ownedBy`）が、形を渡されたら形の決まった行を作る |
| `packages/contracts/src/operations/*.ts`（11 本） | 画面が呼ぶ 76 の操作に、形・理由のコード・見本を書く |
| `packages/contracts/scripts/artifacts.ts` | MCP の入力の `items` にアイテムの形を置く。入力欄の表（`buildInputFields`）と、書いた後の見本の検査（`checkAfter`）を足す |
| `packages/contracts/scripts/generate.ts` | `input-fields.md` を生成物に加え、`checkAfter` の問題で止まる |
| `packages/contracts/generated/*` | 生成物。`npm run generate` で作り直し、手で直さない |
| `apps/web/src/offline/api-transport.ts` | 照合の関数を受けて送る共通の送信（`createGuardedSender`）を切り出す |
| `apps/web/src/offline/item-build.ts`（新設） | アイテムを組んで検査し、冪等キーと件の識別子（`localId`）を作る唯一の場所 |
| `apps/web/src/offline/resend-time.ts`（新設） | 送り直しの直前の API の時刻の読み出しと、期限の判定（`send.ts` から移す） |
| `apps/web/src/offline/outbox.ts` | 件に検査済みのアイテム・`localId`・冪等キーを持たせ、`enqueue` はキーを作らない |
| `apps/web/src/offline/send.ts` | 件のアイテムをそのまま送る。旧形式の件は組み直すか保留にする |
| `apps/web/src/offline/revocation.ts` | `holdDenied` が、保留を保存できたか・競合したか・セッションが替わったかを返す |
| `apps/web/src/offline/sync.ts` | 画面の読み出しを受ける `begin`・`apply` と、直の送信の拒否を受ける `deny` を足す |
| `apps/web/src/app/device-view.ts` | 端末のデータの口に、画面の読み書きが使う入口を足す |
| `apps/web/src/app/device.ts` | 未定の読み出し（`PENDING_READERS`）を、ルートごとのクライアントで読む読み手（`createReaders`）に替える |
| `apps/web/src/app/boot.ts` | `ready` に API の出所を足す（`apiSessionOf` を新設） |
| `apps/web/src/app/operations.ts`（新設） | ルートごとに呼べる操作を型で絞ったクライアントと、画面の読み書きの口を作る |
| `apps/web/src/app/compose.ts` | 場面ごとの照合の関数で送信の口を作り（`senderFor`）、画面の口を渡す。仮の画面と固定の枠のデータを渡さなくなる |
| `apps/web/src/app/App.tsx` | 枠のデータを枠の操作から読み、ルートごとの画面にクライアントと役割を渡す |
| `apps/web/src/routes/router.tsx` | 画面の工場の型（`ScreenFactory`）を `RouteId` で絞る |
| `apps/web/src/screens/shared/read.ts`（新設） | 写しを先に出し、読み直した結果を 6 つの状態に分け、そろえ方へ渡す |
| `apps/web/src/screens/shared/write.ts`（新設） | 入力欄の値からアイテムを組み、操作の区分に従って送り、結果を 3 つに分ける |
| `apps/web/src/screens/shared/form.ts`（新設） | 入力欄の値を操作の `fields` で検査し、外れた項目ごとに文言のキーを返す |
| `apps/web/src/screens/*.tsx`（新設 14 本・変更 2 本） | 16 本のルートの機能の画面とダイアログ |
| `apps/web/src/screens/placeholder.tsx` | 削除する |
| `apps/web/src/ui/document-body.tsx` | リンクの行き先の決まりを引数で受ける（`resolveLink` を新設） |
| `apps/web/src/ui/app-frame.tsx` | 場所の一覧と件数を、読み込み中と読めない状態を含めて受ける |
| `apps/web/src/dummy/dummy-client.ts` | URL の値と書いた後の記録から見本の選び方を組み、`Date` を付けて返す |
| `apps/web/src/dummy/device.ts` | 仮の画面の操作（`DUMMY_ACTIONS`）を消し、確定待ちの 1 件を共通の組み立てで置く |
| `apps/web/src/i18n/ja.json`・`en.json` | 画面・入力の外れ・理由の文言 |
| `.dependency-cruiser.cjs` | 画面から汎用のクライアントと送信への import を落とす規則（`screens-use-route-client-only`） |
| `apps/web/e2e/support/measure.ts` | 待ち時間を幅とワーカーごとのファイルに書き、手数を終わりの表示まで数える |
| `apps/web/e2e/support/{merge-timings,merge-timings-cli,budget-scenes,timings-setup,timings-reporter}.ts`（新設） | 待ち時間の記録をまとめ、手数の目標の場面の不足で落とす |
| `apps/web/playwright.config.ts` | `globalSetup`・`globalTeardown`・`reporter` を置く |
| `apps/web/e2e/*.spec.ts` | 描き分けの組・アクセシビリティ・役割・画面ごとの操作・手数の e2e |
| `docs/specifications/screen-foundation.md`・`screen-offline-data.md` | 直した基盤の振る舞いに書き換える（設計書の決定 9） |

## タスク分解

最初のタスクは、変更の種類（新規作成）に合わせて、1 つの場面を形の定義から画面まで通しで動かす。その後に、詳細設計の依存の向き（スキーマの正本 → 送信 → 読み書き → 画面）に沿って基盤を入れ、設計書の決定 7 の作る順の区切りごとに、操作の形・画面・e2e をそろえて入れる。

どのタスクも、変えた基盤の振る舞いを、同じタスクで基盤の確定仕様（`screen-foundation.md`・`screen-offline-data.md`）にも書く（決定 9）。形を変えたタスクは `npm run generate` で生成物を作り直してコミットする。

### Task 1: 枠の待っている件数を、形を書いた操作の生成したサンプルからダミーで出す

- **対象ファイル:** `packages/contracts/src/operations/marks.ts`・`waiting_counts.get` を持つ操作のファイル・`packages/contracts/generated/`・`apps/web/src/app/operations.ts`（`frameClientOf` だけ）・`apps/web/src/app/compose.ts`・`apps/web/src/app/App.tsx`・`apps/web/src/ui/app-frame.tsx`・`apps/web/test/route-client.test.ts`・`apps/web/test/compose.test.ts`
- **変更内容:** `ownedBy` が形を受けるようにし、`waiting_counts.get` 1 つに形と見本を書く。枠のクライアントでその操作を読み、固定の件数の代わりに生成したサンプルの値をバッジに出す。ダミーのクライアントはこのタスクでは変えず、今の `createDummyTransport` が生成したサンプルを返すことを使う
- **満たす受け入れ条件:** 無し（24 と 26 の土台。形の定義から画面までの経路を、後のタスクより先に 1 本通す）
- **進め方:** 枠のバッジがサンプルの値を出す失敗するテスト → 通す最小実装 → 整理

### Task 2: 操作の定義の器と、生成物の検査を足す

- **対象ファイル:** `packages/contracts/src/operation.ts`・`reasons.ts`・`client.ts`・`scripts/artifacts.ts`・`scripts/generate.ts`・`generated/`（`input-fields.md` の新設を含む）・`test/client.test.ts`・`test/artifacts.test.ts`・`test/operations-roundtrip.test.ts`
- **変更内容:** `fields`・`after`・見本の種類（`byRole`・`after`・`byProject`）・`itemWith`・`keepsAccessReason`・`keepsAccess` の印を足す。`buildMcpTools` は MCP の入力の `items` の要素にアイテムの JSON Schema を置く。`checkExamples` は書いた後の見本も検査し、`checkAfter` と `buildInputFields` を足す。`pickDummy` を新設する。操作の形はまだ書かず、テストの中の定義で器の振る舞いを確かめる
- **満たす受け入れ条件:** 28・29。19 と 24 と I14 の MCP の入力の行の土台
- **進め方:** 判別つきの union の `fields` を zod・JSON Schema・OpenAPI に通して合否がそろうテストと、`after` の指す項目が無い定義で生成が落ちるテスト → 通す最小実装 → 整理

### Task 3: 送信の口を、画面を開いたセッションで照合して送る形にそろえる

- **対象ファイル:** `apps/web/src/offline/api-transport.ts`・`apps/web/src/app/boot.ts`・`apps/web/src/app/compose.ts`（`senderFor`）・`apps/web/test/offline/api-transport.test.ts`（新設）・`apps/web/test/boot.test.ts`・`apps/web/test/compose.test.ts`
- **変更内容:** `createApiSender` から `createGuardedSender` を切り出す。`BootState.ready` に API の出所（`api: { baseUrl, session }`）を足す。起動の組み立ては、ログインの切り替えの前・後・端末のデータベースを開けないときの 3 つの場面に合う照合の関数で送信の口を作る。`fetchSelf` と起動の 401 の判定は変えない
- **満たす受け入れ条件:** 無し（設計書のテスト設計の「本番の API の出所」の行を満たす。12・14 の確定の土台）
- **進め方:** 画面を開いた後に別の利用者の token に替わると fetch を呼ばず `aborted` を返すテスト → 通す最小実装 → 整理

### Task 4: 送り直しの期限と、アイテムの共通の組み立てを 1 か所にする

- **対象ファイル:** `apps/web/src/offline/resend-time.ts`（新設）・`item-build.ts`（新設）・`outbox.ts`・`send.ts`・`apps/web/test/offline/resend-time.test.ts`（新設）・`item-build.test.ts`（新設）・`outbox.test.ts`・`send.test.ts`
- **変更内容:** `readTime` と `checkDeadline` を `resend-time.ts` へ移す。`buildItem`・`rebuildLegacy` を作り、`Draft` に検査済みのアイテム・`localId`・冪等キーを足す。`enqueue` はキーを作らず、`bodyOf` はアイテムをそのまま送る。`withdraw` の取り下げの件も共通の組み立てで組む。旧形式の件は、まだ送っていなければ組み直し、組み直せない件と送った後の件は保留の件にする
- **満たす受け入れ条件:** 無し（設計書のテスト設計の「冪等キーの発行元」「送り直しの拒否と期限」の行を満たす。12・20 の土台）
- **進め方:** 確定待ちに置いた承認が、つながった後に確定のときと同じアイテムとキーで送られるテスト → 通す最小実装 → 整理

### Task 5: そろえ方に、画面の読み出しと直の送信の拒否を受ける入口を足す

- **対象ファイル:** `apps/web/src/offline/revocation.ts`・`sync.ts`・`apps/web/src/app/device-view.ts`・`apps/web/test/offline/revocation.test.ts`・`sync.test.ts`・`device-view.test.ts`・`docs/specifications/screen-offline-data.md`
- **変更内容:** `holdDenied` が `held`・`stale`・`session` を返すようにする。`sync.ts` に `begin`・`apply`・`deny` を足し、段 5 の `missing` もこの結果を確かめてから `projects.list` を読み直す。失効の世代（`nd-authz-gen`）を、見られる集合か保留の並びが変わったときだけ進める
- **満たす受け入れ条件:** 無し（2 と MVV の Value 9 の土台。設計書のテスト設計の「直に送った書き込みの拒否」「読み出しの番号」の行のうち、そろえ方の側）
- **進め方:** 保存の照合が `stale` を返したときに、セッションが同じなら競合として返すテスト → 通す最小実装 → 整理

### Task 6: 画面が呼べる操作を型と依存関係の検査で絞り、入力の検査を作る

- **対象ファイル:** `apps/web/src/app/operations.ts`（`routeClientOf`・`createScreenIo`・`roleFor`）・`apps/web/src/routes/router.tsx`・`apps/web/src/screens/shared/form.ts`（新設）・`.dependency-cruiser.cjs`・`tools/test/deps-config.test.ts`・`apps/web/test/route-client.test.ts`・`apps/web/test/form.test.ts`（新設）・`packages/contracts/test/screen-operations.test.ts`（新設）
- **変更内容:** `RouteClient<R>` で、そのルートの操作の名前だけを受ける。画面のファイルから汎用のクライアントと送信を import すると落ちる規則を足す。`checkFields` は `fields` の zod の issue の `path` を入力欄に当て、文言のキーを返す
- **満たす受け入れ条件:** 26。19 の土台
- **進め方:** 表の外の操作の名前を型が拒むテストと、画面のファイルから `createOperationClient` を import する違反例で依存関係の検査が落ちるテスト → 通す最小実装 → 整理

### Task 7: 画面の読み出しを作る

- **対象ファイル:** `apps/web/src/screens/shared/read.ts`（新設）・`apps/web/test/read.test.tsx`（新設）
- **変更内容:** `useScreenRead`・`classifyRead`・`toScreenRead`・`mergePage`・`handleAuthReply`・`createMemoryHold` を作る。写しへ置く単位・読む条件ごとの写し・読み出しの番号とセッション・共有ロックの内側の反映・描くときの世代の照合・端末のデータを使えないときのメモリの保留・R16 のプロジェクトごとの読み分けを、詳細設計の「読み出し」の節のとおりに作る
- **満たす受け入れ条件:** 無し（2・8 の土台。設計書のテスト設計の「写しへ置く単位」「読む条件ごとの写し」「会話の写しの並び」の行）
- **進め方:** 先に送った読み出しの 200 が失効の後に届いても写しにも表示にも出ないテスト → 通す最小実装 → 整理

### Task 8: 画面の書き込みを作る

- **対象ファイル:** `apps/web/src/screens/shared/write.ts`（新設）・`apps/web/test/write.test.ts`（新設）
- **変更内容:** `createWriter`・`classifyDirect`・`deniedProjectOf`・`judgeReread`・`resendWaitMs` を作る。操作の 3 つの区分での送り分け・結果の 3 つの分け方・同じキーでの送り直し・未適用の終了の判定・画面を離れた後の引き継ぎ（排他ロックと「照合できない間の印」）・1 度だけ返す値を受け取れなかったときの案内・直に送った書き込みの拒否を、詳細設計の「書き込み」の節のとおりに作る
- **満たす受け入れ条件:** 無し（12・14・16・20 の土台）
- **進め方:** 409 `in_progress` を受けると同じアイテムと同じキーで送り直し、上限で「確定したかを確かめられませんでした」を出すテスト → 通す最小実装 → 整理
- **実装の中で決めたこと（2026-11-29、conductor）:**
  - 端末のデータを使えるときの送信中の記録の置き場（`DirectRecords`）の端末側の実装（#12 の保留の件の行の種類・暗号化・確認と登録の 1 つのトランザクション・保留の一覧での出し方）と、`DeviceView.screen` からの受け渡しは、この単位に含める。対象ファイルに `apps/web/src/offline/device-view.ts` と、置き場を持つ `apps/web/src/offline/` のファイル・そのテストを足す。理由: `write.ts` が口の型を持ち、同じ単位で端末に書く実装まで確かめられる。送信中の記録の暗号化した保存は秘密と端末のデータ（C1・C3）に関わり、後の画面の単位へ分けない
  - 直の送り直しの時刻の新しさの照合（`timed`）も、この単位で `RouteClient.call` から送信の口へ渡せるようにする。理由: 設計の「送り直し」の安全の条件で、`write.ts` の送り直しと同じ単位で確かめる
  - `write.ts` の `REREAD` の状態の項目（`approvals.get`・`questions.get`・`sprints.get`・`projects.get`・`invitations.accept`）の値は、操作の形を書く Task 14・15・18・19 でそろえる。この単位では仮の値のまま `REREAD` の 1 か所に置く

### Task 9: ダミーのクライアントと資料の本文を、機能の画面に要る形に直す

- **対象ファイル:** `apps/web/src/dummy/dummy-client.ts`・`apps/web/src/dummy/device.ts`（確定待ちの 1 件を共通の組み立てで置く）・`apps/web/src/ui/document-body.tsx`・`apps/web/test/dummy-client.test.ts`・`apps/web/test/ui.test.tsx`・`docs/specifications/screen-foundation.md`
- **変更内容:** `connection=online`・`role`・`failure` を足し、`scenario=error` を要求全体の 503 にする。書いた後の記録（`createAfterLog`）と見本の選択順、ダミーの時計（`createDummyClock`）を作る。資料の本文は、リンクの行き先の決まり（`app-or-github` が既定、`app-or-https`）を引数で受ける
- **満たす受け入れ条件:** 無し（1・6・24 の土台）
- **進め方:** `scenario=error` で `failures` を選ばず要求全体の 503 を返すテストと、画面と同じパスで別のオリジンの URL を押せる形にしないテスト → 通す最小実装 → 整理

### Task 10: 描き分けの組とアクセシビリティの e2e を足す

- **対象ファイル:** `apps/web/e2e/matrix.spec.ts`（新設）・`apps/web/e2e/a11y.spec.ts`（新設）・`apps/web/package.json`・`package-lock.json`
- **変更内容:** `@axe-core/playwright` を開発の依存に足す。1 本のルートと 1 つの幅ごとに 1 つのテストにして、15 の組を順に開く（決定 8）。組の始めに端末のデータベースとダミーの書き込みの記録を消す。期待は「オンラインの空と見つからないの出し方」の表から作り、この時点では仮の画面も 5 つの状態を出すことを見る
- **満たす受け入れ条件:** 無し（1・23 の土台。全部のルートが機能の画面になる Task 21 で満たす）
- **進め方:** 組の始めに写しを消さないと前の組の写しで `slow` を描いて落ちることを確かめる → 通す最小実装 → 整理

### Task 11: 枠とナビゲーションと場所の切り替えを、枠の操作から作る（区切り 1）

- **対象ファイル:** 枠の操作（`organizers.list`・`teams.list`・`projects.list`）を持つ操作のファイル・`generated/`・`apps/web/src/app/App.tsx`（`useFrameData`・`SCREENS`）・`apps/web/src/ui/app-frame.tsx`・`apps/web/src/app/device.ts`（`createReaders`）・`apps/web/src/i18n/ja.json`・`en.json`・`apps/web/e2e/roles.spec.ts`（新設）・`docs/specifications/screen-foundation.md`
- **変更内容:** 固定の `FrameData` を、枠の操作の読み出しに替える。`teams.list` の `my_role` を、R8 では対象のプロジェクトの割り当て先、R9〜R13 ではルートの `teamId` の行から取り、画面へ渡す。#196 が持つ枠の細部（今の場所の題・場所の一覧の並びと「チームを作る」・PC の持ち主のチームの行き先・スマートフォンの固定の帯）には手を入れない
- **満たす受け入れ条件:** 無し（17 の役割の出所の土台）
- **進め方:** 前に開いたチームと対象のチームの役割が違う場合に、対象のチームの役割を渡すテスト → 通す最小実装 → 整理

### Task 12: オーガナイザーの一覧と会話を作る（区切り 2 の前半。R2・R15）

- **対象ファイル:** `organizers.*`・`organizer_messages.*`・`notices.mark_read` を持つ操作のファイル・`generated/`・`apps/web/src/screens/organizers.tsx`（新設）・`organizer-chat.tsx`（新設）・`apps/web/src/i18n/ja.json`・`en.json`・`apps/web/test/screens.test.tsx`・`apps/web/e2e/organizers.spec.ts`（新設）
- **変更内容:** R2 の一覧（止まったものが上・終わったものは 7 日以内だけ畳む）と、R15 の会話（入力欄は立てた人だけ・取り下げ・項目の種類ごとの出し方・答えの Markdown は `app-or-github`）を作る。会話の送信と取り下げの書いた後の見本を書く
- **満たす受け入れ条件:** 3・4・5・6
- **進め方:** 止まったオーガナイザーが動いているものより上に出る e2e → 通す最小実装 → 整理
- **実装の中で決めたこと（2026-11-29、conductor。worker の報告の 3 つの問いへの答え）:**
  - ID の種類のプレフィックス: オーガナイザーを `org`、会話の項目を `msg` とし、`docs/design/api.md` の「ID の種類のプレフィックス」の表と `packages/contracts/src/ids.ts` の `ID_KINDS` に足す。プレフィックスの数を数えるテスト（`values.test.ts` など）は 18 に直す。理由: 設計書の「操作の形の決め方」が ID を `<種類のプレフィックス>_<UUIDv7>` にすると定めており、表に無いと形を書けない。足すだけで、ほかの種類は変えない
  - 立てた人の見分け方: `organizers.list`・`organizers.get` の結果の行に `created_by`（data.md の列）を持たせ、起動が読んだ自分の利用者の ID（`users-client.ts` の `UserRow` の `id`）を `RouteScreenProps` の `self` として画面へ渡して照らす。立てた人でない人と `ended` の場合は単体テスト（`screens.test.tsx`）で確かめ、ダミーの `role` は広げない。理由: 結果の行の項目は data.md の列で、画面だけの組み立ての項目を API に足さない。自分の ID は画面の口の値で、API の形を変えない
  - キャッシュ中の項目の先映し: (a) `organizer_messages.create` を送る列へ置くとき、同じトランザクションで会話の写し（`organizer-messages`）の `items` の末尾に `answer_tag` つきの項目を先に映す。(b) `ScreenDevice` に `withdraw(answerTag)` を足す。(c) 書き込みの結果の `queued` に `answerTag` を持たせる。(d) ダミーの端末は、形の決まった操作の送る列の件をダミーの送り手（書いた後の記録つき）へ回す。対象ファイルに `apps/web/src/offline/`・`apps/web/src/screens/shared/write.ts`・`apps/web/src/dummy/device.ts` とそのテストを足す。理由: screens.md がキャッシュして送る操作を画面の写しに先に映すと定め、`send.ts` の `sentIdWrite`・`withdraw` もそれを前提にしている。先映しを書く場所が無いと受け入れ条件 5 を満たせない
  - ルートごとのクライアントと画面の口（`routeClientOf`・`createScreenIo`）を App の組み立てへ通す配線も、この単位で行う。通した書き出しの `@internal` は外す

Task 12 は、会話の見出しのうち状態のバッジ・止まった理由・承認待ちの件数までを作る。実行の場所の表示、オーガナイザーを終える・再開する操作、止まった理由に応じた手は、Task 23 が作る。

### Task 13: 承認待ちの一覧を作る（区切り 2 の後半。R16）

- **対象ファイル:** `approvals.list`・`questions.list`・`sprints.list`・`notices.list` を持つ操作のファイル・`generated/`・`apps/web/src/screens/approvals.tsx`（新設）・`apps/web/src/i18n/ja.json`・`en.json`・`apps/web/test/screens.test.tsx`・`apps/web/e2e/approvals.spec.ts`（新設。R16 の分）
- **変更内容:** 止まったオーガナイザー・人を待つもの・動いているスプリントの順の 3 つの節を作る。プロジェクトごとのアイテムで読み、読めなかったプロジェクトの数だけを出す。一覧の操作に、プロジェクト別の見本（`byProject`）を書く
- **満たす受け入れ条件:** 7・8
- **進め方:** 人を待つものが待ち始めた古い順に並び、押すと移って既読になる e2e → 通す最小実装 → 整理

### Task 14: 承認の詳細と問いを作る（区切り 3。R6・R7）

- **対象ファイル:** `approvals.get`・`approvals.answer`・`questions.get`・`questions.answer` を持つ操作のファイル・`generated/`・`apps/web/src/screens/approval-detail.tsx`（新設）・`question.tsx`（新設）・`apps/web/src/i18n/ja.json`・`en.json`・`apps/web/test/screens.test.tsx`・`apps/web/e2e/approvals.spec.ts`（R6・R7 の分を足す）
- **変更内容:** 承認は確認のダイアログなしの 1 手で確定し、要約値の先頭 8 文字を出す。差し戻しは理由が空なら確定しない。起票の依頼は 2 つの答えだけにする。答えの語ごとの書いた後の見本を書く。R7 は選択肢と「推し」を出し、前もって選ばない
- **満たす受け入れ条件:** 12・13・14・15
- **進め方:** 理由が空の差し戻しで「差し戻す理由を書いてください」を出して確定しない e2e → 通す最小実装 → 整理
- **実装の中で決めたこと（2026-11-30、worker）:**
  - 確定待ちのバッジに期限と取り下げを出すために、`ScreenDevice`（`app/device-view.ts`）へ `pendingOf(targetId)` と `watch(listener)` を足した。今までの `pending()` は対象の ID だけを返し、期限と取り下げる件が分からない
  - R6・R7 の `notices.mark_read` は作っていない。このルートの操作の表に `notices.list` が無く、開いた画面が通知の ID を知る手段が設計に無い（R16 から開くと R16 が既読にする）
  - 確定待ちが後の送信で拒まれた理由を R6・R7 に出すために、`ScreenDevice` へ `takeRejection(targetId)` を足した。拒否の理由は端末の操作の結果にだけあり、画面が読む口が無かった（レビューの指摘）
  - R6・R7 の「新しく送る」は、確定を押した時点の答えを送る。押した後も入力欄は変えられるので、確認のダイアログに送る内容（答え・理由・外す課題）を出す（レビューの指摘）

### Task 15: スプリントの一覧と詳細を作る（区切り 4。R3・R5）

- **対象ファイル:** `projects.get`・`sprints.get`・`lanes.list`・`progress_events.list`・`usage_records.list`・`sprints.cancel` を持つ操作のファイル・`generated/`・`apps/web/src/screens/sprints.tsx`（新設）・`sprint-detail.tsx`（新設）・`apps/web/src/i18n/ja.json`・`en.json`・`apps/web/test/screens.test.tsx`・`apps/web/e2e/sprints.spec.ts`（新設）・`apps/web/e2e/confirm.spec.ts`
- **変更内容:** R3 はスプリントの行と「始める」へのリンクを出す。R5 は見出し・人を待つもの・レーン・進捗の事象（新しい順の 50 件と読み足し）・取り消す（確認のダイアログ・オフラインでは確定待ち）を出す
- **満たす受け入れ条件:** 9・11
- **進め方:** 「取り消す」が確認のダイアログを出してから確定する e2e → 通す最小実装 → 整理
- **実装の中で決めたこと（2026-11-30、worker）:**
  - R5 の「このスプリントの待ち」を読むために、`approvals.list`・`questions.list` のアイテムに任意の条件 `sprint_id` を足した（api.md の「ページ送り」の `<条件>`）。ダミーは行を絞らないので、画面も行の `sprint_id` で絞る
  - `projects.get` は R3 が読む名前と版だけを持つ形にした。R8 が読む項目は Task 18 が足す。形の未定の操作の例として `projects.get` を使っていた contracts のテスト（`artifacts.test.ts`・`generate.test.ts`・`client.test.ts`）は、画面に無い `issue_requests.create` へ替えた
  - `usage_records.list` は `sprint_id` で絞るアイテムだけを持つ。R12 の絞り込みは Task 20 が足す。費用は通貨ごとに最小単位で足してから出す
  - 描き分けとアクセシビリティの e2e の URL（`e2e/support/combos.ts`）は、`projectId` と `sprintId` を見本の ID にした。プロジェクトで絞る一覧のダミーは、見本に無いプロジェクトを 404 にするため
  - `dummy.spec.ts` は、R3 が機能の画面になり空の scenario で「見つからない」を出すので、一覧の画面の R16 で確かめる形にした
- **実装の中で決めたこと（2026-11-30、conductor。worker の問い「仮の画面に頼る confirm.spec.ts の扱い」への答え）:**
  - `apps/web/e2e/confirm.spec.ts` は、この単位で機能の画面の確定待ちの e2e に書き直す（案 a）。R3 が機能の画面になり、仮の画面の操作（「チームを作る」「承認する（受付中）」など）が `/p/prj_example` から消えるため。残る仮の画面（R4・R8〜R13）はオフラインで読めないルートで、行き先を移すだけでは通らない
  - 書き直しの先は、オフラインで読める機能の画面の確定待ちの操作（R6 の承認する・R5 の取り消す）とする。確かめる中身（つながっていない間は確定しない・つながった後に今の状態と合うものだけ確定する・食い違いの理由を出す・再読み込みの後も拒まれた件を読めて破棄できる・connection=pending と offline の見え方）は今の 4 件から減らさない。ダミーの見本の状態（受付中・受付終了・資料が変わった）は見本の行で作る
  - 選ばなかった案: (b) Task 21 まで試験を外す（その間 #12 の確定待ちの通しの確かめが無くなる）、(c) e2e 用に仮の画面のルートを残す（Task 21 で消す仮の画面に試験が頼り続ける）
  - Task 21 の対象ファイルに confirm.spec.ts が無かったのは計画の漏れで、この単位で書き直すので Task 21 には足さない
- **実装の中で決めたこと（2026-11-30、worker。confirm.spec.ts の書き直し）:**
  - 形の決まった操作の確定待ちを、つながった後に対象ごとに拒ませるため、書き込みの見本に拒む見本 `examples.refusals`（対象の ID → アイテムの失敗の理由のコード）を足した。ダミーの選び方は `failure` の値の次に当てる。`approvals.answer` は、承認待ちの一覧の見本に足した受付の終わった依頼（`state_mismatch`）と資料の変わった依頼（`version_mismatch`）を拒む。2 件は `sprint_id` を持たず、R5 の「このスプリントの待ち」を変えない
  - `connection=pending` の確定待ちの 1 件は、仮の画面の操作から、R6 の見本の先頭の依頼への「承認する」に替えた。`scenario` で一覧の見本が空か 404 になっても保留へ移らないよう、ダミーのそろえ方はその依頼のプロジェクトとチームを、仮の画面の操作の対象と同じく見られるものとして足す
  - 送った順の記録（`data-nd-sent`）は、形の決まった操作の書き込みの対象の ID も残す。キャッシュして送る操作（通知の既読）の順を、R16 の行を押す順で確かめる
  - R16 を開いた直後に行を押すと、R6 が「見つからないか、見る権限がありません」を出すことがある（変更の前の HEAD でも 45 回中 2 回）。この単位の外の不具合なので直さず、e2e は一覧の写しが置かれてから押す

### Task 16: スプリントを始める画面を作る（区切り 5。R4）

- **対象ファイル:** `issue_candidates.list`・`usage.get`・`execution_settings.get`・`sprints.create` を持つ操作のファイル・`generated/`・`apps/web/src/screens/sprint-start.tsx`（新設）・`apps/web/src/i18n/ja.json`・`en.json`・`apps/web/test/screens.test.tsx`・`apps/web/e2e/sprints.spec.ts`（R4 の分を足す）
- **変更内容:** 課題の選択（0 件と 21 件の文言）・使える量の上限での不可・候補 0 件の文言・409 `credential_rotation_in_progress` の文言を作る。結果の分からない開始は残った件の「確かめ直す」を主の操作にし、「別のスプリントとして始める」だけが新しいキーを作る
- **満たす受け入れ条件:** 10
- **進め方:** 21 件を選ぶと「1 回に選べるのは 20 件までです」を出して確定しない e2e → 通す最小実装 → 整理
- **実装で決めたこと:** 設計で形が決まっていなかった点は、次のように決めた。最後の項目は、設計が足りないためにこの区切りでは作っていない画面の部品である
  - `usage.get` と `execution_settings.get` のアイテムは、チームの ID だけで指す（`operations/team-scope.ts`）。認可はチームの操作として席で判定する（docs/design/api.md の「判定の決まり」）。値はチームに割り当てたプロジェクトの全部を合わせたものなので、委任の主体（オーガナイザー専用の委任を含む）は、そのチームに今割り当てたプロジェクトが 1 件以上あり、その全部が委任の範囲に入るときだけ通す。1 つでも範囲の外にあるとき、0 件のときは 404 にする（`packages/core/src/authorize.ts` のチームの対象の判定。チームを指すほかの操作にも同じく掛かる）。R4 の画面は、どの画面にも出す場所の一覧のために読んでいる `projects.list` の行から、そのプロジェクトの今の割り当て先のチームを取る。プロジェクトの ID で指す形は作らない。プロジェクトが見えるかで通すと、1 つのプロジェクトに絞った委任が、範囲の外のプロジェクトも合わせたチームの月の使った額・上限額・既定の設定を読めてしまうためである
  - R12 へのリンクのチームは `usage.get` の結果の `team_id` から取る。読めていなければ `projects.list` の行のチームを使う
  - レーンの順は、レーンごとに「先に終えるレーン」を 1 つ選ぶ形にし、輪になる選択肢は出さない
  - オフラインでは共通の「つながると読めます」を出す（受け入れ条件 2 の「読めない」ルートの文言）
  - screens.md の R4 にある「課題の番号で足す」欄と、GitHub App が課題を読めないときの表示（「リポジトリを読めません」と R8 へのリンク）は、この区切りでは作っていない。取りやめたのではなく、後に回した。どちらも画面はサーバーが返す理由のコードで表示を分けるが、その理由のコードの名前が設計に無いためである。名前を設計で決め、その後に R4 へ足す作業をこの計画のタスクに入れることを、課題「スプリントを始める画面: 課題の番号で足す欄と『リポジトリを読めません』の表示に要る理由のコードが設計に無い」（ https://github.com/devbasex/nd-factory/issues/255 ）で追う

### Task 17: 自分の設定とサインインの画面を作る（区切り 6。R14・R1）

- **対象ファイル:** `users.*`・`login_links.create`・`logins.*`・`notification_targets.*`・`delegations.*`・`sessions.*` を持つ操作のファイル・`generated/`・`apps/web/src/screens/me.tsx`・`signin.tsx`・`apps/web/src/app/compose.ts`（`linkLogin`・`unlinkCurrent` の入口と、R14 の利用者の表示の出所）・`apps/web/src/i18n/ja.json`・`en.json`・`apps/web/test/screens.test.tsx`・`apps/web/e2e/settings.spec.ts`（新設。R14 の分）
- **変更内容:** R14 の利用者の表示は、本番では起動の `fetchSelf` の結果、ダミーでは `users.get` のサンプルから出す。つなぐ流れと今のログインの外しは入口へ渡し、`write.ts` を通さない。委任の token は 1 度だけ出す。R1 は `scenario` によらず通常のサインインの画面を出す
- **満たす受け入れ条件:** 16
- **進め方:** 確認のダイアログで「つなぐ」を押したときだけ結ぶ e2e → 通す最小実装 → 整理

### Task 18: プロジェクトの設定と、プロジェクトを作る画面を作る（区切り 7 の 1 つ目。R8・R10）

- **対象ファイル:** `projects.update`・`projects.close`・`projects.create`・`repositories.*`・`github_installations.*`・`project_transfers.create`・`project_transfers.delete` を持つ操作のファイル・`generated/`・`apps/web/src/screens/project-settings.tsx`（新設）・`project-new.tsx`（新設）・`apps/web/src/i18n/ja.json`・`en.json`・`apps/web/test/screens.test.tsx`・`apps/web/e2e/settings.spec.ts`（R8・R10 の分を足す）
- **変更内容:** R8 の名前・リポジトリ・割り当てと、409 `credential_rotation_in_progress`・`project_transfer_in_progress` の文言を作る。オフラインで新しく開くと中身を出さず、表示したまま切れたときは割り当てを移す・取り下げる・閉じるを確定待ちにできる。R10 はメンバーに案内の文を出す
- **満たす受け入れ条件:** 20
- **進め方:** R8 で 409 `project_transfer_in_progress` を受けると理由の文言を出して確定しない e2e → 通す最小実装 → 整理
- **実装で決めたこと:** 設計で形が決まっていなかった点は、次のように決めた。最後の 2 項目は、設計が足りないためにこの区切りでは作っていない画面の部品である
  - `projects.get` は、割り当てを移す途中の状態（`transfer`。移行の ID・移す先のチームの ID と名前・状態の 3 値 `stopping`・`waiting`・`withdrawn`・作った時刻）と、移す・閉じると止まる終わっていないスプリントの数（`unfinished_sprints`）を持つ。確認のダイアログの「止まるスプリントの数」は R8 の操作の一覧に `sprints.list` が無いので、この数から出す。書き込みの読み直し（`write.ts` の `REREAD`）が `transfer` の有無で移行の作成を判定する形に合わせた
  - `projects.create` の入力欄は、主のリポジトリを 1 つの欄（`primary_repository`）に、サブを別の欄（`sub_repositories`、10 件まで）に持つ。主がちょうど 1 つ（I1）を形で表し、主を選ばないと必須の欄の文言「主のリポジトリを 1 つ選んでください」を出す。サブを数えると要素 1 つの書き込みが 15 件になるので、全部か無かの上限を 19 から 6 にした（`docs/specifications/contracts-and-core.md` の表も直した）
  - `repositories.add` はサブのリポジトリを 1 つずつ足す（主は作るときに決める）。`repositories.remove` と `projects.close` は書いた後の見本に行を消す形が無いので反映先を持たず、外した後は読み直し、閉じた後はオーガナイザーの一覧へ移る
  - 割り当てを移す先の選択肢と、割り当てたチームの名前は、枠の `teams.list` の行から出す。枠の値（`FrameState`）に `teams` を足した
  - 確定待ちの件は、移す・閉じるはプロジェクトの ID、取り下げるは移行の ID を対象に置く（`write.ts` の対象の決め方のまま）。プロジェクトの確定待ちがある間は、移す・閉じるを出さずにバッジを出す
  - R10 は、役割が分からない（`teams.list` に対象のチームが無いか読めていない）ときも作る欄を出し、メンバーと分かったときだけ案内を出す。認可はサーバーが決める
  - R8 の 409 の「スプリントが止まりきっていない」は、理由のコードの名前が設計に無いので、`projects.close` の理由に足していない。`project_transfer_in_progress`・`credential_rotation_in_progress` は `project_transfers.create` の理由に置いた（I20 が名を挙げる操作）
  - R10 の「GitHub App を入れる」（GitHub へ移り R10 へ戻る）と、戻りの `github_installations.link` は作っていない。導入の URL が画面の設定に無く、結ぶ操作の入力（結ぶ人の GitHub の token と許すリポジトリの選び方）が設計に無いためで、`github_installations.link` は形の未定のまま残した
- **実装の中で決めたこと（2026-11-30、conductor。worker の問い「設計に無い 2 点を設計の課題に回すか」への答え）:** 回す。R10 の GitHub App の導入の流れと `github_installations.link` の形、R8 の「スプリントが止まりきっていない」の理由のコードは #259 で設計 PR を通して決め、決めた後に #28 の計画のタスクへ入れる（Task 16 の #255 と同じ扱い）。名前と入力が設計に無いまま画面とサーバーの形を作ると、後で設計とコードの両方を直すことになるため。この単位はこの 2 つを作らずに PR へ進める

### Task 19: チームの画面を作る（区切り 7 の 2 つ目。R9）

- **対象ファイル:** `teams.get`・`teams.update`・`teams.create`・`seats.*`・`invitations.*`・`project_transfers.list`・`project_transfers.accept` を持つ操作のファイル・`generated/`・`apps/web/src/screens/team.tsx`（新設）・`apps/web/src/i18n/ja.json`・`en.json`・`apps/web/test/screens.test.tsx`・`apps/web/e2e/settings.spec.ts`（R9 の分を足す）
- **変更内容:** 席・招待・プロジェクト・受け入れ待ちと、チームを作る・人を招くのダイアログを作る。メンバーにも全員の席を出す。招待のリンク（クエリパラメータ `invitation`）から開いたときは、招待を受ける操作だけを出す
- **満たす受け入れ条件:** 無し（17・19 のうち R9 の分。全部の設定の画面がそろう Task 21 で満たす）
- **進め方:** 招待のリンクから開くと `teams.get` と `seats.list` を読まず、招待を受ける操作だけを出すテスト → 通す最小実装 → 整理
- **実装で決めたこと:** 設計で形が決まっていなかった点は、次のように決めた。最後の項目は、設計が足りないためにこの区切りでは作っていない部品である
  - 席の行自身の ID は利用者の ID（`user_id`）にした。data.md の席の行はチームと利用者の組で決まり、席の ID の種類（`ID_KINDS`）が無いため。詳細設計の入力欄の表の `seats.update`・`seats.delete` の `seat_id` を `user_id` に直した
  - `seats.list` の行は利用者の ID・呼び名（空なら「呼び名がありません」を出す）・役割・加えた時刻・版を持つ。`invitations.list` の行は招待の ID・メールアドレス・役割・状態（`pending`・`accepted`・`withdrawn`・`expired`。data.md の招待の行の時刻から導く値）・作った時刻・期限を持つ。取り下げた招待は行を消さず、状態を `withdrawn` にする
  - `invitations.accept` は入力欄を持たず、アイテムは招待の ID・チームの ID・冪等キーである。反映先は、本人の所属を返す `teams.list` と、加わったチームの `teams.get` にした。ダミーの招待のリンクの見本は、受ける前の `teams.list` に無いチーム（`acme-guest-1`）への招待で、受けると場所の一覧に出て、役割はメンバーになる
  - `project_transfers.list` は受け入れ先のチームの ID で読み、行は移行の ID・プロジェクトの ID と名前・移す元のチームの ID と名前・移す先のチームの ID・状態（`stopping`・`waiting`）・照合に使うプロジェクトの版・作った時刻を持つ。受け入れるは止め終えた（`waiting`）移行だけに出す。`project_transfers.accept` のアイテムは移行の ID・受け入れ先のチームの ID・版で、受け入れ先はまだプロジェクトを見られないので、プロジェクトの ID を持たせない
  - `seats.delete` と `project_transfers.accept` は、書いた後の見本に行を消す形が無いので反映先を持たず、確定の後に読み直す
  - チームを作るは席の役割で許されない操作でないので、メンバーにも出す。作った後と招待を受けた後は、枠の場所の一覧を読み直す。そのため枠の値（`FrameState`）に `reloadPlaces` を足した（`docs/specifications/screen-foundation.md` も直した）。招待の受け入れの読み直し（`write.ts` の `REREAD`）が枠の `teams.list` を読むので、R9 へ枠のクライアントを渡し、書き込みの口（`useWriter`・`useSettingsAction`）が受けるようにした
  - 読み出しは、チームと席を主の組にし、招待・プロジェクト・受け入れ待ちを別の組にして並べて読む。1 つの組の読み出しは順に送るので、5 本を 1 組にすると `scenario=slow`（1 本 2 秒）で描き分けの e2e の待ち（10 秒）を超えたため
  - ダミーの書いた後の記録の引き方を変えた。アイテムに対象の ID が無い一覧（`teams.list`・`projects.list` など）は、組で引かず、その読み出しのすべての組の記録を当てる（`DummyPick` の `afterAll`。確定仕様の `pickDummy` の行も直した）。招待を受けたチームと作ったチームを場所の一覧に出すため（2026-11-30、conductor の決定）
  - 「最後の持ち主を外す・メンバーにする: 409 の理由を出す」（screens.md の R9 の行）は、理由のコードの名前が設計に無いので、`seats.update`・`seats.delete` の理由に足していない。今は 409 を受けると、理由のコードの汎用の文言を出す

- **実装の中で決めたこと（2026-11-30、conductor。worker の問い「最後の持ち主を外す・メンバーにするの 409 の理由のコードを設計の課題に回すか」への答え）:** 回す。理由のコードの名前と返す操作は #262 で設計 PR を通して決め、決めた後に #28 の計画のタスクへ入れる（Task 16 の #255・Task 18 の #259 と同じ扱い）。この単位はこの表示を作らずに PR へ進める。押す操作を含む R9 の e2e とアクセシビリティの検査は、この機械の Chromium で走らないので CI で確かめる

### Task 20: 実行の場所・使える量と費用・操作の記録の画面を作る（区切り 7 の 3 つ目。R11・R12・R13）

- **対象ファイル:** `execution_settings.update`・`model_keys.*`・`machines.*`・`spend_caps.update`・`audit_records.list` を持つ操作のファイル・`generated/`・`apps/web/src/screens/execution.tsx`（新設）・`usage.tsx`（新設）・`audit.tsx`（新設）・`apps/web/src/i18n/ja.json`・`en.json`・`apps/web/test/screens.test.tsx`・`apps/web/e2e/settings.spec.ts`（R11〜R13 の分を足す）
- **変更内容:** R11 は `byok` のキーの値を出さず、手元のマシンの登録のダイアログを持つ。R12 は上限額を今月の使った額より小さくすると確認のダイアログを出す。R13 はメンバーに主体の絞り込みを出さない。`audit_records.list` に役割ごとの見本（`byRole`）を書く
- **満たす受け入れ条件:** 18
- **進め方:** R12 で上限額を使った額より小さくすると確認のダイアログの文言が出る e2e → 通す最小実装 → 整理
- **実装で決めたこと:** 設計で形が決まっていなかった点は、次のように決めた。最後の 3 項目は、設計が足りないためにこの区切りでは作っていない画面の部品である
  - `execution_settings.get` と `usage.get` に `examples.empty` を書いた（#28 の設計の「いつもある設定を読む」）。`usage.get` の空は、今月まだ使っておらず上限額を決めていない月で、R12 は上限額が無いときに未設定の状態（`data-state="unset"`）を出す。`execution_settings.get` の空は、チームを作ったときの既定（ホステッド・`managed`）のままの設定で、R11 は持ち込みのキーも手元のマシンも無いときに未設定の状態を出す。実行の設定の 2 列はいつも値を持つので、設定そのものに未設定が無いためである
  - `model_keys.list` の行は、キーの ID（`key_`）・提供元（`provider`、1〜64 文字）・足した時刻・最後に使った時刻（まだ使っていなければ `null`）だけを持つ。キーの値と値の一部は、行・結果・見本・生成物のどれにも無い（`model_keys.create` の `key` は入力欄にだけある）。提供元の値の一覧は設計に無いので、文字列で受ける。R11 のキーの欄は値を伏せて出し（`TextField` の `secret`）、送ったときと閉じたときに画面の状態から消す
  - `machines.list` の行は、マシンの ID・名前・状態（外していない 4 つ: `pending`・`online`・`offline`・`suspended`）・最後のハートビート・同時に動かすレーン数（1〜20）・鍵の保存先（`hardware`・`file`）・止めた理由（`token_reused`・`owner_reported`）・nd ランタイムのバージョン・時計のずれ（秒）を持つ。列の名前と型の細部は #7 が決める（data.md の手元のマシン）ので、#7 が直してよい最初の形である
  - `machines.delete` は、machine.md の決定 170 のとおり、外す理由の種類 `removal_kind`（必須。既定の選択を置かない）と任意の `reason` を受ける。詳細設計の入力欄の表の `machines.delete` の行に `removal_kind` を足した
  - `spend_caps.update` の入力欄は `amount`（通貨の最小単位の整数、0〜100 億）だけで、通貨はチームの通貨のまま送らない。R12 は画面で主の単位の額を受け、通貨の最小単位より細かい桁と数でない値を `fields.spend_caps_update.amount.invalid` で拒む。上限額を外す（上限なしに戻す）形は設計に無いので作っていない
  - `audit_records.list` は、絞り込みの入力欄（`project_id`・`actor`（利用者の ID）・`entry`・`from`・`to`。どれも省ける）とチームの ID でアイテムを作る。行は記録の ID・時刻・主体（人・委任（だれのどのクライアントか）・主体の決まらない `system`）・入口・操作・対象・結果（`ok`・`partial`・`rejected` と HTTP の状態と理由のコード）だけを持ち、秘密と個人情報の列を持たない。役割ごとの見本（`byRole`）は、持ち主がほかの人とその委任と `system` の記録を含む 4 件、メンバーが自分と自分の委任の 2 件である。R13 の主体の絞り込みの選択肢は、読めた記録に現れた人から作る（R13 の操作の一覧に席の一覧が無いため）。期間は「24 時間・7 日・30 日以内」の選択から `from` を決める
  - R12 の費用の記録は、`usage_records.list` を、枠の `projects.list` の行からこのチームに今割り当てたプロジェクトを指して新しい順に読み（1 ページ 100 件。下で古い分を読み足す）、スプリントごとに通貨ごとの最小単位で足して出す。行を押すとそのスプリントの詳細（R5）を開く。`usage_records.list` のアイテムは変えていない
  - 設定の画面が共有する部品（書き込みの結果の文言・照合できない間の確認・入力欄の検査・別の組で読む一覧の状態）を `screens/shared/settings-parts.tsx` に移し、R9 もそれを使う
  - R11 の手元のマシンの登録のダイアログは、最初の段の案内だけを出して先へ進まず、`machines.create` を送らない。最初の段に出す配布物の URL と SHA-256 を返す読み取りの操作の名前を #7 が決めていないためで、配布の目録がまだ置かれていない間と同じ見え方である（machine.md の「最初の反映」）。`machines.create` は形の未定のまま残した。止めたマシンの消去を人が確かめる操作も、名前が #7 で決まっていないので作っていない
  - R12 の「料金プランの名前」は、`usage.get` の結果にも R12 の操作の一覧のほかの操作にも項目が無いので出していない
  - 409 `machine_key_retired` の案内は、登録のダイアログが `machines.create` を送らないので作っていない

- **実装の中で決めたこと（2026-11-30、conductor。worker の問い「設計に無い 4 部品を設計の課題へ回すか」への答え）:** 回す。マシンの登録のダイアログの 2・3 段と `machines.create`、止めたマシンの消去の確認、R12 の料金プランの名前、409 `machine_key_retired` の案内は #266 で設計 PR を通して決め（#7 が決める操作は #7 に合わせる）、決めた後に #28 の計画のタスクへ入れる（#255・#259・#262 と同じ扱い）。この単位はこの 4 つを作らずに PR へ進める

### Task 21: 仮の画面を消し、16 本のルートの描き分けを合格させる

- **対象ファイル:** `apps/web/src/screens/placeholder.tsx`（削除）・`apps/web/src/dummy/device.ts`（`DUMMY_ACTIONS` を消す）・`apps/web/src/app/compose.ts`（`placeholder` を渡さなくなる）・`apps/web/src/app/App.tsx`（`SCREENS` を 16 本にする）・`apps/web/e2e/matrix.spec.ts`・`a11y.spec.ts`・`roles.spec.ts`・`dummy.spec.ts`・`apps/web/test/screens.test.tsx`・`docs/specifications/screen-foundation.md`
- **変更内容:** 仮の画面と専用の表示データを消す。描き分けの期待から仮の画面の扱いを外し、16 本のルートがすべて機能の画面で 720 の組とアクセシビリティの検査を通ることを見る。役割の e2e を R8〜R13 のすべてにそろえる
- **満たす受け入れ条件:** 1・2・17・19・21・23・24・25・27
- **進め方:** 仮の画面を 1 本残すと落ちる検査 → 通す最小実装 → 整理
- **実装の中で決めたこと（2026-11-30、worker）:**
  - 仮の画面を 1 本残すと落ちる検査: `SCREENS` の型を R1 のほかの 15 本の必須の表にし（欠けは型検査で落ちる）、単体テスト（`screens.test.tsx` の「機能の画面の表」）が表のルートの集合と、画面の置き場に仮の画面のモジュールが無いことを見る
  - 仮の画面を消すと、本番の成果物から遅れて読むチャンクが無くなり、SW 更新の e2e（`sw-update.spec.ts`。旧い版のタブが自分の版のチャンクを取れること）が確かめる先を失う。対象ファイルの外だが、設定の画面（R8〜R13。オフラインで読めず、開く回数も少ない）を `React.lazy` で分けて読み込み、e2e は R13 のチャンクで確かめる（`e2e/support/releases.ts`）
  - ダミーの端末のデータの、仮の画面の操作の作り物の形（`STAND_IN_OPS`）・対象の ID の末尾で拒む表（`REFUSALS`）・そろえ方に足していた仮の操作の対象のプロジェクトとチームも一緒に消した。送る列の件は、すべて生成したサンプルの送り手へ回す
  - 役割の e2e: 設定の画面の個々の場面は `settings.spec.ts` にあるので、`roles.spec.ts` には R8〜R13 の 6 本を同じ形（持ち主には変える操作が出て、メンバーには出ずに読む項目が出る）でそろえる表のテストを足した

### Task 22: 手数の目標の 11 場面と、待ち時間の記録をそろえる

- **対象ファイル:** `apps/web/e2e/support/measure.ts`・`merge-timings.ts`（新設）・`merge-timings-cli.ts`（新設）・`budget-scenes.ts`（新設）・`timings-setup.ts`（新設）・`timings-reporter.ts`（新設）・`apps/web/playwright.config.ts`・`apps/web/e2e/budget.spec.ts`・`apps/web/test/merge-timings.test.ts`（新設）・`docs/specifications/screen-foundation.md`
- **変更内容:** `recordTiming` を幅とワーカーごとのファイルに書き、`globalTeardown` でまとめて場面の不足で落とす。`countActions` は終わりの表示を受ける。`budget.spec.ts` は `BUDGET_SCENES` の 11 場面からテストを作る。11 場面の画面がすべてそろうのはこの時点なので、`full` の範囲の検査はこのタスクで入れる
- **満たす受け入れ条件:** 22
- **進め方:** `full` の実行で場面のテストを 1 つ消すと落ちるテスト（`merge-timings.test.ts`） → 通す最小実装 → 整理

### Task 23: 会話の見出しに、実行の場所と終える・再開するを足す（R2・R15）

番号は後から足したので 23 だが、Task 21 より前に行う。Task 21 は R2・R15 を含む全部の画面がそろっていることを確かめるためである。

- **対象ファイル:** `organizers.close`・`organizers.resume` を持つ操作のファイル（`operations/organizers.ts`）・`generated/`・`apps/web/src/screens/organizer-chat.tsx`・`organizers.tsx`・`apps/web/src/i18n/ja.json`・`en.json`・`apps/web/test/screens.test.tsx`・`apps/web/e2e/organizers.spec.ts`
- **変更内容:** `organizers.close` と `organizers.resume` の形・理由のコード（`organizer_owner_only` など）・書いた後の見本を書く。会話の見出し（R15 と、R2 の右の段）に、実行の場所と、立てた人だけに出す「終える」「再開する」を置く。「終える」は確認のダイアログ（始めたスプリントは止まらないことと、戻せないことを出し、任意の理由の欄を持つ）を通す。止まったオーガナイザーには、理由に応じた手（再開する・実行の場所の設定・使える量）を出す（[screens.md の「オーガナイザー（一覧と会話）」](../docs/design/screens.md#オーガナイザー一覧と会話)）
- **未確認:** 実行の場所を、どの読み出しから出すか。R2・R15 の操作の一覧には実行の設定の読み出しが無いので、オーガナイザーの行の項目にできるかを、このタスクの初めに確かめる。操作の一覧を変える必要があれば、設計の Pull Request を先に出す
- **満たす受け入れ条件:** 無し（画面の文書の F24 の「終える・再開する」）
- **進め方:** 立てた人に「再開する」が出て、押すと状態のバッジが変わる e2e → 通す最小実装 → 整理
- **実装の中で決めたこと（2026-11-30、worker）:**
  - 未確認だった実行の場所の出所: オーガナイザーの行（`organizers.list`・`organizers.get` の結果）に `place` を足した。data.md の「実行の設定」が、オーガナイザーの持つ実行の場所を立てた時の値を写した記録と定めており、行の項目は data.md の列から取る決まり（Task 12）に合う。操作の一覧は変えないので、設計の Pull Request は出していない
  - `organizers.close` と `organizers.resume` は、どちらも `organizer_id`・`version`・冪等キーをアイテムに持つ。終えるは専用の委任を取り消してレーンを止め（外へ働きかける）、再開するは新しい専用の委任を作るため（api.md の「冪等キー」）。バージョンは organizer.md の「読んだ時の状態とバージョンを条件に」から取った。終えるの理由は任意で、取り下げと同じ上限（2000 字）にした
  - 理由のコード: どちらも `organizer_owner_only`。再開するには、照合の表の立てる・再開するの列から `organizer_limit`・`project_transfer_in_progress`・`credential_rotation_in_progress`・`monthly_cap_reached`（使える量の判定）を足した
  - 止まった理由ごとの手: 再開するは `delegation_ended`・`project_transferred`・`usage_limit`・`organizer_limit`・`start_failed` に出す。`creator_lost_access` は organizer.md の「再開できない。終える」に従い出さない。`machine_offline` はマシンが戻ると自動で戻るので出さない。設定の画面への手は、`usage_limit` が R12（使える量）、`start_failed` と `machine_offline` が R11（実行の場所）。チームは枠の `projectTeams` から取り、読めなければ出さない
  - 見出しは `organizers.tsx` の `OrganizerHead` に置き、R15 と R2 の右の段の両方から使う。終える・再開するは「つながってから押す」の区分（オフラインでは押せない）
  - e2e（`organizers.spec.ts` の 2 件）は書いたが、worker の環境ではブラウザの描画の枠（requestAnimationFrame）が進まず、変更の前の HEAD の既存の e2e も同じくクリックの待ちで落ちるため、打てていない

## レビューの単位

1 つの課題の見込みの差分が 1,000 行を大きく超えるので、タスクの依存の向きで分ける（基盤 → 区切りごとの画面）。どの単位も単独でテストが通り、終えた後も画面が動く。行数は追加と削除の和で、`git diff --shortstat <ベース>...HEAD -- . ':(exclude)packages/contracts/generated' ':(exclude)package-lock.json' ':(exclude)apps/web/src/routes/route-operations.generated.ts'` で数える（生成物とロックファイルは数えない）。

| 単位 | 含むタスク | 満たす受け入れ条件 | 見込みの差分の行数 | 実行順 | 先に要る単位 | マージの順 | 実際の行数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 通しの 1 場面 | Task 1 | 無し | 350 | 1 | 無し | 1 | 375 |
| 操作の定義の器 | Task 2 | 28:28・28:29 | 800 | 2 | 通しの 1 場面（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 2 |  |
| 送信の口 | Task 3 | 無し | 450 | 3 | 操作の定義の器（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 3 | 590 |
| 送り直しの期限と共通の組み立て | Task 4 | 無し | 800 | 4 | 送信の口（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 4 | 1085 |
| そろえ方の入口 | Task 5 | 無し | 750 | 5 | 送り直しの期限と共通の組み立て（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 5 | 1008 |
| ルートごとのクライアントと入力の検査 | Task 6 | 28:26 | 500 | 6 | そろえ方の入口（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 6 | 641 |
| 画面の読み出し | Task 7 | 無し | 900 | 7 | ルートごとのクライアントと入力の検査（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 7 | 1678 |
| 画面の書き込み | Task 8 | 無し | 950 | 8 | 画面の読み出し（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 8 | 1482 |
| ダミーと資料の本文 | Task 9 | 無し | 650 | 9 | 画面の書き込み（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 9 | 947 |
| 描き分けとアクセシビリティの e2e | Task 10 | 無し | 350 | 10 | ダミーと資料の本文（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 10 |  |
| 区切り 1 枠 | Task 11 | 無し | 500 | 11 | 描き分けとアクセシビリティの e2e（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 11 | 640 |
| 区切り 2 R2・R15 | Task 12 | 28:3・28:4・28:5・28:6 | 950 | 12 | 区切り 1 枠（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 12 | 2259 |
| 区切り 2 R16 | Task 13 | 28:7・28:8 | 700 | 13 | 区切り 2 R2・R15（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 13 |  |
| 区切り 3 R6・R7 | Task 14 | 28:12・28:13・28:14・28:15 | 900 | 14 | 区切り 2 R16（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 14 | 1954 |
| 区切り 4 R3・R5 | Task 15 | 28:9・28:11 | 800 | 15 | 区切り 3 R6・R7（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 15 | 2069 |
| 区切り 5 R4 | Task 16 | 28:10 | 600 | 16 | 区切り 4 R3・R5（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 16 | 1299 |
| 区切り 6 R14・R1 | Task 17 | 28:16 | 950 | 17 | 区切り 5 R4（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 17 | 1607 |
| 区切り 7 R8・R10 | Task 18 | 28:20 | 850 | 18 | 区切り 6 R14・R1（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 18 | 1884 |
| 区切り 7 R9 | Task 19 | 無し | 750 | 19 | 区切り 7 R8・R10（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 19 | 1742 |
| 区切り 7 R11・R12・R13 | Task 20 | 28:18 | 850 | 20 | 区切り 7 R9（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 20 | 2101 |
| 区切り 2 R2・R15 の見出しと終える・再開する | Task 23 | 無し | 500 | 21 | 区切り 7 R11・R12・R13（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 21 |  |
| 仮の画面の削除と描き分けの合格 | Task 21 | 28:1・28:2・28:17・28:19・28:21・28:23・28:24・28:25・28:27 | 500 | 22 | 区切り 2 R2・R15 の見出しと終える・再開する（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 22 |  |
| 手数の目標と待ち時間の記録 | Task 22 | 28:22 | 450 | 23 | 仮の画面の削除と描き分けの合格（実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る）） | 23 | 1011 |

満たす受け入れ条件が「無し」の単位は、後の単位が満たす条件の土台だけを入れる単位である。何の土台かは、各タスクの「満たす受け入れ条件」に書いた。見込みは、詳細設計の関数の数と、今のファイルの行数（`send.ts` 540 行・`outbox.ts` 358 行・`sync.ts` 348 行・`artifacts.ts` 516 行など）から見積もった。区切りの単位で 1,000 行を超えそうになったら、実装の途中で画面ごとに分け直す。

## 並列と直列

| 実行順 | この実行順の単位 | 並列に流れる単位（依存が無く、触るファイルが重ならない） | 直列に残す依存と理由 |
| --- | --- | --- | --- |
| 1 | 通しの 1 場面 | 通しの 1 場面: 無し | 無し |
| 2 | 操作の定義の器 | 操作の定義の器: 無し | 通しの 1 場面 → 操作の定義の器: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |
| 3 | 送信の口 | 送信の口: 無し | 操作の定義の器 → 送信の口: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |
| 4 | 送り直しの期限と共通の組み立て | 送り直しの期限と共通の組み立て: 無し | 送信の口 → 送り直しの期限と共通の組み立て: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |
| 5 | そろえ方の入口 | そろえ方の入口: 無し | 送り直しの期限と共通の組み立て → そろえ方の入口: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |
| 6 | ルートごとのクライアントと入力の検査 | ルートごとのクライアントと入力の検査: 無し | そろえ方の入口 → ルートごとのクライアントと入力の検査: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |
| 7 | 画面の読み出し | 画面の読み出し: 無し | ルートごとのクライアントと入力の検査 → 画面の読み出し: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |
| 8 | 画面の書き込み | 画面の書き込み: 無し | 画面の読み出し → 画面の書き込み: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |
| 9 | ダミーと資料の本文 | ダミーと資料の本文: 無し | 画面の書き込み → ダミーと資料の本文: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |
| 10 | 描き分けとアクセシビリティの e2e | 描き分けとアクセシビリティの e2e: 無し | ダミーと資料の本文 → 描き分けとアクセシビリティの e2e: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |
| 11 | 区切り 1 枠 | 区切り 1 枠: 無し | 描き分けとアクセシビリティの e2e → 区切り 1 枠: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |
| 12 | 区切り 2 R2・R15 | 区切り 2 R2・R15: 無し | 区切り 1 枠 → 区切り 2 R2・R15: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |
| 13 | 区切り 2 R16 | 区切り 2 R16: 無し | 区切り 2 R2・R15 → 区切り 2 R16: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |
| 14 | 区切り 3 R6・R7 | 区切り 3 R6・R7: 無し | 区切り 2 R16 → 区切り 3 R6・R7: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |
| 15 | 区切り 4 R3・R5 | 区切り 4 R3・R5: 無し | 区切り 3 R6・R7 → 区切り 4 R3・R5: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |
| 16 | 区切り 5 R4 | 区切り 5 R4: 無し | 区切り 4 R3・R5 → 区切り 5 R4: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |
| 17 | 区切り 6 R14・R1 | 区切り 6 R14・R1: 無し | 区切り 5 R4 → 区切り 6 R14・R1: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |
| 18 | 区切り 7 R8・R10 | 区切り 7 R8・R10: 無し | 区切り 6 R14・R1 → 区切り 7 R8・R10: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |
| 19 | 区切り 7 R9 | 区切り 7 R9: 無し | 区切り 7 R8・R10 → 区切り 7 R9: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |
| 20 | 区切り 7 R11・R12・R13 | 区切り 7 R11・R12・R13: 無し | 区切り 7 R9 → 区切り 7 R11・R12・R13: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |
| 21 | 区切り 2 R2・R15 の見出しと終える・再開する | 区切り 2 R2・R15 の見出しと終える・再開する: 無し | 区切り 7 R11・R12・R13 → 区切り 2 R2・R15 の見出しと終える・再開する: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |
| 22 | 仮の画面の削除と描き分けの合格 | 仮の画面の削除と描き分けの合格: 無し | 区切り 2 R2・R15 の見出しと終える・再開する → 仮の画面の削除と描き分けの合格: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |
| 23 | 手数の目標と待ち時間の記録 | 手数の目標と待ち時間の記録: 無し | 仮の画面の削除と描き分けの合格 → 手数の目標と待ち時間の記録: 実装計画の単位の並びで直前の単位（前の版が直列に流した順。同じ画面の部品と生成物を触る） |

## リファクタリングの時機

| 時機 | 対象 | 理由 |
| --- | --- | --- |
| 実装の前（準備のリファクタリング） | しない | 最も大きい `send.ts` は 540 行で、触るのは 22 タスク中 1 タスク（Task 4）、覆うテストは `send.test.ts` に 40 件ある。`sync.ts` は 348 行で、触るのは Task 5 だけ、テストは 15 件ある。どちらもタスクが集中せず、構造の直し（`checkDeadline` を `resend-time.ts` へ移すなど）は Task 4 の中で設計どおりに行う |
| 実装の中 | 各タスクで行う | `tdd-cycle` のリファクタリングのステップ |
| スプリントの終わり（cross-refactoring） | 画面の確認のダイアログの理由の欄、画面ごとの `ReadState` の出し分け、`operations/*.ts` の共通の値の形、`ja.json`・`en.json` のキーの並び | 理由の欄つきの確認のダイアログは Task 12・15・17〜20 の画面が同じ形で持つ。`ReadState` の出し分けは Task 12〜20 の 14 本の画面が持つ。`operations/projects.ts` などの操作のファイルと翻訳のファイルは、Task 11〜20 の複数の単位が触る |

## リスクと対処

| リスク | 対処 |
| --- | --- |
| 設計書の決定 1（76 の操作の最初の形をこの課題が書く）と決定 9（基盤の確定仕様を同じ Pull Request で直す）は、設計承認ゲートの判断を要する。承認されなければ、この分け方の前提が崩れる | この計画は、両方が承認された前提で並べている。決定 1 が承認されなければ、操作の形を書く Task 1・2・11〜20 は受け持つ課題を待つ。決定 9 が承認されなければ、Task 3〜5・9 の基盤の直しと確定仕様の直しを、先に出す 1 つの Pull Request にまとめる |
| 決定 1 が承認されたら、api.md の分担の表と決定 56 を直す全体の設計の Pull Request を、この課題の実装より先に出す（設計書の決定 1） | Task 1 を始める前に、その Pull Request がマージされたことを確かめる |
| 23 の単位で、1 つのスプリントに収まらないおそれがある（設計書の「未確認のまま残ること」） | 子を分けるかは設計承認ゲートの前に決める。分けるときの切れ目は、この表の単位の境目（基盤の Task 1〜10 と、区切りの Task 11〜23）を使う |
| 描き分けとアクセシビリティの e2e（720 の組と 240 回の検査）が CI のジョブの上限を超えるおそれがある | Task 10 と Task 21 の単位の Pull Request で、CI の e2e のジョブの時間を測る。上限を超えたら `--shard` で分け、Task 22 の `ND_TIMINGS_SCOPE` と shard の集め方を使う |
| 同じファイル（`App.tsx`・`app-frame.tsx`・`compose.ts`）を、画面の基盤の続き（[#196](https://github.com/devbasex/nd-factory/issues/196)）と利用者とチーム（[#4](https://github.com/devbasex/nd-factory/issues/4)）も触る | Task 11 は #196 が持つ枠の細部に手を入れない。Task 17 は `fetchSelf`・`users-client.ts`・`PUT /v1/users` を消さない（消すのは #4） |

## 切り戻し手順

- 単位ごとの Pull Request をスプリントブランチへ入れるので、単位の Pull Request を後ろから順に revert すれば、その単位の前まで戻せる。データベースの移行は無い
- Task 4 を入れた後に端末の送る列へ置いた新しい形式の件は、Task 4 を revert すると旧い組み立てで送られる。この組み立ては `strictObject` のアイテムに拒まれ、件は保留の件になる。本番の環境へ出るのは `main` へのマージの後なので、切り戻しの影響は検証環境の端末だけである

## 完了の定義

- [ ] 受け入れ条件 1〜29 をすべて満たし、条件ごとに、設計書の「テスト設計」の行の検証手段と結果が対応している
- [ ] CI の `check`（`npm run check`：lint・型検査・生成物の差・単体テスト）と `e2e`（`npm run e2e`）が通る。このリポジトリはテストを CI に寄せる（`.ndf/project.json` の `test.ci.only`）
- [ ] `npm run build -w apps/web` のダミーの混入の検査と、CI の漏れの検査が通る
- [ ] 「レビューの単位」の表の実際の行数を書き足した
