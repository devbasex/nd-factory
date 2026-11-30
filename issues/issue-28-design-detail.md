# #28 の詳細設計: 16 本のルートの機能の画面と、スキーマの正本から作るダミーデータ

設計文書 [issue-28-design.md](./issue-28-design.md) の構成要素と構造を、ファイルと関数の粒度へ下ろした文書である。読み手は実装する人とコードレビュー担当で、要る構成要素の節だけを引いて読む。決定・受け入れ条件・用語（写し・送る列・確定待ち・保留の件・枠の操作・R1〜R16 など）は設計文書の「用語」と「決定の記録」のとおりで、ここでは説明し直さない。

この課題では新しい関数を 2 つ以上作り、既存の関数のシグネチャも変える（`createDummyTransport`・`checkDeadline`・`recordTiming` など）。そのため、設計文書の中には入れず、別のファイルにした。

## 地図

パッケージ・モジュール構成（触るファイルだけ。`*` は新設、`-` は削除）:

```text
packages/contracts/
  src/operation.ts            fields・after・見本の種類を足す
  src/reasons.ts              権限の喪失を示さない印を足す
  src/client.ts               ダミーの見本の選び方を引数で受ける
  src/operations/marks.ts     形を持つ行の作り手を足す
  src/operations/{users,teams,projects,sprints,decisions,notices,delegations,execution,machines,usage,organizers}.ts
  scripts/artifacts.ts        MCP の入力の形・入力欄の表・after と見本の検査
  scripts/generate.ts         input-fields.md を書く
  generated/                  operations.schema.json・openapi.json・mcp-tools.json・reasons.json・pending.json・dummy/・input-fields.md*
  test/{client,artifacts,operations-roundtrip}.test.ts、test/screen-operations.test.ts*
apps/web/
  src/app/{boot.ts,compose.ts,App.tsx,device.ts,device-view.ts}、src/app/operations.ts*
  src/offline/{api-transport.ts,outbox.ts,revocation.ts,send.ts,sync.ts}、src/offline/{item-build.ts*,resend-time.ts*}
  src/screens/shared/{read.ts*,write.ts*,form.ts*}
  src/screens/{signin,me}.tsx、src/screens/<14 本の機能の画面>.tsx*、src/screens/placeholder.tsx-
  src/ui/{document-body.tsx,app-frame.tsx}、src/dummy/{dummy-client.ts,device.ts}、src/routes/router.tsx
  src/i18n/{ja,en}.json
  e2e/{matrix,a11y,roles,organizers,approvals,sprints,settings}.spec.ts*、e2e/{budget,dummy}.spec.ts
  e2e/support/measure.ts、e2e/support/{merge-timings.ts*,merge-timings-cli.ts*,budget-scenes.ts*,timings-setup.ts*,timings-reporter.ts*}、playwright.config.ts
  test/…（各節の「単体テストの観点」）
.dependency-cruiser.cjs、tools/test/deps-config.test.ts
docs/specifications/{screen-foundation,screen-offline-data}.md
```

この設計の実装の後の依存の向き: `packages/contracts` は zod だけに依存し、`apps/web` から一方向に読まれる。`apps/web` の中は、設計文書の「構成要素」の図のとおり `app/` → `screens/` → `ui/`・`i18n/` の向きを保つ。例外は `screens/shared/` が読む次の 2 つである。1 つは `app/operations.ts` の型で、`import type` で型だけを読む。もう 1 つは `offline/` の `item-build.ts` と、写し・送る列・確定待ちの型である。`offline/resend-time.ts` は送信の口を引数で受け、`app/` も `screens/` も読まない。`dummy/` を読むのは `app/compose.ts` の動的な import だけである。どの向きにも循環は無い。この設計では、依存関係の検査（`.dependency-cruiser.cjs`）に規則を足し、`screens/` から汎用のクライアントと送信への import を落とす。

| パス | 種類 | 役割 1 文 | 依存する先 | クラスまたはモジュール | メソッドと最上位の関数 |
| --- | --- | --- | --- | --- | --- |
| `packages/contracts/src/operation.ts` | 変更 | 操作の定義に入力欄の形・書いた後の反映先・役割別と書いた後の見本を足す | zod・`reasons.ts` | モジュール | `defineOperation`（変更）・`itemWith`（新設）・`keepsAccessReason`（新設） |
| `packages/contracts/src/reasons.ts` | 変更 | 理由のコードに「権限の喪失を示さない」印を持たせる | zod | モジュール | `ReasonDef` の型（変更） |
| `packages/contracts/src/client.ts` | 変更 | ダミーの送り手が、見本の選び方を呼び手から受ける | `operation.ts`・`operations/index.ts` | モジュール | `createDummyTransport`（変更）・`pickDummy`（新設） |
| `packages/contracts/src/operations/marks.ts` | 変更 | 行の作り手が、形を渡されたら形の決まった行を作る | `operation.ts` | モジュール | `ownedBy`（変更） |
| `packages/contracts/src/operations/*.ts`（11 本） | 変更 | 画面が呼ぶ 76 の操作に形・理由・見本を書く | `marks.ts`・`values.ts`・`ids.ts` | モジュール | 各 `*_OPERATIONS` の行 |
| `packages/contracts/scripts/artifacts.ts` | 変更 | MCP の入力の `items` にアイテムの形を置き、入力欄の表と after の検査を足す | `operation.ts` | モジュール | `buildMcpTools`（変更）・`examplesOf`（変更）・`buildDummy`（変更）・`checkExamples`（変更）・`checkAfter`（新設）・`buildInputFields`（新設） |
| `packages/contracts/scripts/generate.ts` | 変更 | `input-fields.md` を生成物に加え、`checkAfter` の問題で止まる | `artifacts.ts` | モジュール | `operationFiles`（変更） |
| `packages/contracts/generated/*` | 変更 | 生成物。手で直さない | — | — | — |
| `apps/web/src/offline/api-transport.ts` | 変更 | 照合の関数を受けて送る共通の送信を切り出す | `client.ts`・`db.ts`・`quarantine.ts` | モジュール | `createGuardedSender`（新設）・`createApiSender`（変更） |
| `apps/web/src/offline/item-build.ts` | 新設 | アイテムを組んで検査し、冪等キーと件の識別子を作る唯一の場所 | `operation.ts`・`@nd-factory/core/ids` | モジュール | `buildItem`・`rebuildLegacy` |
| `apps/web/src/offline/resend-time.ts` | 新設 | 送り直しの直前の API の時刻の読み出しと、期限の判定 | `api-transport.ts`（型）・`send-wait.ts` | モジュール | `readApiTime`・`checkDeadline`・`dateOf` |
| `apps/web/src/offline/outbox.ts` | 変更 | 件に検査済みのアイテム・`localId`・キーを持たせ、`enqueue` は作らない | `item-build.ts`（型） | モジュール | `Draft`・`OutboxBody` の型（変更）・`enqueue`（変更）・`outboxRowOf`（変更）・`localIdOf`（新設） |
| `apps/web/src/offline/send.ts` | 変更 | 件のアイテムをそのまま送り、旧形式の件を組み直すか保留にする | `item-build.ts`・`resend-time.ts` | モジュール | `createSender`（変更）・`bodyOf`（変更）・`readTime`（変更）・`withdraw`（変更）。`checkDeadline` は `resend-time.ts` へ移す |
| `apps/web/src/offline/revocation.ts` | 変更 | `holdDenied` が保留を保存できたかを返す | `guarded-commit.ts` | モジュール | `holdDenied`（変更） |
| `apps/web/src/offline/sync.ts` | 変更 | 画面の読み出しを受ける `begin`・`apply` と、直の送信の拒否を受ける `deny` を足す | `authz.ts`・`revocation.ts`・`cache-store.ts` | モジュール | `createSync`（変更）・`Sync` の型（変更） |
| `apps/web/src/app/device-view.ts` | 変更 | 端末のデータの口に、画面の読み書きが使う入口を足す | `sync.ts`・`outbox.ts` | モジュール | `createDeviceView`（変更）・`DeviceView` の型（変更） |
| `apps/web/src/app/device.ts` | 変更 | 未定の読み出しを、ルートごとのクライアントで読む読み手に替える | `operations.ts` | モジュール | `createReaders`（新設）。`PENDING_READERS` を消す |
| `apps/web/src/app/boot.ts` | 変更 | `ready` に API の出所を足す | `users-client.ts`・`login-store.ts` | モジュール | `boot`（変更）・`BootState` の型（変更）・`apiSessionOf`（新設） |
| `apps/web/src/app/operations.ts` | 新設 | ルートごとに呼べる操作を型で絞ったクライアントと、画面の読み書きの口を作る | `client.ts`・`api-transport.ts`・`resend-time.ts`・`route-operations.generated.ts` | モジュール | `routeClientOf`・`frameClientOf`・`createScreenIo`・`roleFor` |
| `apps/web/src/app/compose.ts` | 変更 | 場面ごとの照合の関数で送信の口を作り、画面の口を渡す | `operations.ts`・`api-transport.ts` | モジュール | `composeApp`（変更）・`realDeps`（変更）・`senderFor`（新設） |
| `apps/web/src/app/App.tsx` | 変更 | 枠のデータを枠の操作から読み、ルートごとの画面にクライアントと役割を渡す | `operations.ts`・`screens/*` | モジュール | `Screen`（変更）・`Ready`（変更）・`useFrameData`（新設）・`SCREENS`（新設） |
| `apps/web/src/routes/router.tsx` | 変更 | ルートの要素を 1 度だけ作る今の形のまま、画面の工場の型を `RouteId` で絞る | `route-table.ts` | モジュール | `ScreenFactory` の型（変更） |
| `apps/web/src/screens/shared/read.ts` | 新設 | 写しを先に出し、読み直した結果を 6 つの状態に分け、そろえ方へ渡す | `app/operations.ts`（型）・`offline/*` | モジュール | `useScreenRead`・`classifyRead`・`toScreenRead`・`mergePage`・`handleAuthReply`・`createMemoryHold` |
| `apps/web/src/screens/shared/write.ts` | 新設 | 入力欄の値からアイテムを組み、操作の区分に従って送り、結果を 3 つに分ける | `read.ts`・`form.ts`・`offline/item-build.ts` | モジュール | `createWriter`・`classifyDirect`・`deniedProjectOf`・`judgeReread`・`resendWaitMs` |
| `apps/web/src/screens/shared/form.ts` | 新設 | 入力欄の値を操作の `fields` で検査し、外れた項目ごとに文言のキーを返す | `operation.ts`・`i18n` | モジュール | `checkFields`・`failureKindOf`・`focusFirstError` |
| `apps/web/src/screens/*.tsx`（新設 14 本・変更 2 本） | 新設 / 変更 | 16 本のルートの機能の画面とダイアログ | `screens/shared/*`・`ui/*`・`i18n` | モジュール（React の部品） | 各画面の部品（「機能の画面」の表） |
| `apps/web/src/screens/placeholder.tsx` | 削除 | 仮の画面 | — | — | — |
| `apps/web/src/ui/document-body.tsx` | 変更 | リンクの行き先の決まりを引数で受ける | `route-table.ts` | モジュール | `DocumentBody`（変更）・`resolveLink`（新設） |
| `apps/web/src/ui/app-frame.tsx` | 変更 | 場所の一覧と件数を、読み込み中と読めないを含めて受ける | — | モジュール | `AppFrame`（変更） |
| `apps/web/src/dummy/dummy-client.ts` | 変更 | URL の値と書いた後の記録から見本の選び方を組み、Date を付けて返す | `client.ts`・`generated/dummy` | モジュール | `createDummyApp`（変更）・`readDummyParams`（新設）・`createAfterLog`（新設）・`createDummyClock`（新設） |
| `apps/web/src/dummy/device.ts` | 変更 | 仮の画面の操作を消し、確定待ちの 1 件を共通の組み立てで置く | `device-view.ts`・`item-build.ts` | モジュール | `openDummyDevice`（変更）。`DUMMY_ACTIONS` を消す |
| `apps/web/src/i18n/ja.json`・`en.json` | 変更 | 画面・入力の外れ・理由の文言 | — | — | — |
| `.dependency-cruiser.cjs` | 変更 | 画面から汎用のクライアントと送信への import を落とす | — | — | 規則 `screens-use-route-client-only` |
| `apps/web/e2e/support/measure.ts` | 変更 | 待ち時間を幅とワーカーごとのファイルに書き、手数を終わりの表示まで数える | `@playwright/test` | モジュール | `recordTiming`（変更）・`countActions`（変更） |
| `apps/web/e2e/support/merge-timings.ts` | 新設 | 全体の終わりに今回の実行の記録を 1 つにまとめ、場面の不足で落とす | `node:fs`・`budget-scenes.ts` | モジュール | `teardown`（既定の書き出し。`FullConfig` を受ける）・`mergeTimings` |
| `apps/web/e2e/support/merge-timings-cli.ts` | 新設 | 全 shard を集めるジョブの入口 | `merge-timings.ts` | モジュール | `main` |
| `apps/web/e2e/support/budget-scenes.ts` | 新設 | 手数の目標の 11 場面の定数 | — | モジュール | `BUDGET_SCENES` |
| `apps/web/e2e/support/timings-setup.ts` | 新設 | 全体の始めに前の実行の記録を消し、実行の ID を置く | `node:fs` | モジュール | `clearTimings`（既定の書き出し） |
| `apps/web/playwright.config.ts` | 変更 | `globalSetup` に `timings-setup.ts`、`globalTeardown` に `merge-timings.ts`、`reporter` に `timings-reporter.ts` を置く | — | — | — |
| `apps/web/e2e/support/timings-reporter.ts` | 新設 | その実行が受け持った手数の目標のテストを、場面と幅の組で書き出す | `@playwright/test/reporter` | クラス | `TimingsReporter.onBegin` |
| `apps/web/e2e/*.spec.ts` | 新設 / 変更 | 描き分けの組・アクセシビリティ・役割・画面ごとの操作・手数 | `support/*`・`@axe-core/playwright` | — | 各テスト |
| `docs/specifications/screen-foundation.md`・`screen-offline-data.md` | 変更 | 直した基盤の振る舞いに書き換える（決定 9） | — | — | — |

## 操作の形

満たす決定: 決定 1、受け入れ条件 24・19・28、I14

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `defineOperation` | `packages/contracts/src/operation.ts` | 変更 | `<N, I extends Shape, R extends ResultShape>(def: OperationInput<N, I, R>) => OperationDef<N, I, R>` | 今の印の検査に、`fields`・`after`・見本の種類の検査を足して定義を返す |
| `itemWith` | `packages/contracts/src/operation.ts` | 新設 | `<F extends FieldsShape, E extends z.ZodRawShape>(fields: F, extra: E) => ItemOfFields<F, E>` | 入力欄の形に、ルートの ID・照合の値・冪等キーの項目を足したアイテムの形を `strictObject` で作る |
| `keepsAccessReason` | `packages/contracts/src/operation.ts` | 新設 | `(op: OperationDef, code: string) => boolean` | その操作でその理由のコードが「権限の喪失を示さない」印を持つかを返す |
| `ownedBy` | `packages/contracts/src/operations/marks.ts` | 変更 | `(owner: IssueNumber) => { read, write, human, self }`。`read`・`write`・`human` は最後の引数に `shape?: OperationShape` を受ける | `shape` があれば形の決まった行を、無ければ今のとおり形の未定の行を作る |

- `defineOperation`
  - 事前条件: `fields` を持つなら `item` は `itemWith(fields, …)` で作った形である
  - 事後条件: 返す定義の `fields` は `FieldsShape | null`、`after` は `readonly AfterTarget[]`（既定は空）、`examples` は `byRole` と `after` の鍵を持ちうる
- `itemWith`
  - 事前条件: `fields` は `z.strictObject` か、`z.strictObject` だけの `z.discriminatedUnion` である。`extra` の鍵は `fields` の鍵と重ならない
  - 事後条件: 判別つきの union なら、各枝に `extra` を足した枝の union を返す（zod の `pick` と `extend` を union に掛けない）

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `defineOperation` | `fields` が refinement を持つ | `refine`・`superRefine` を使った | 形の `def.checks` を再帰で見る | 止める（`OperationDefinitionError` を投げる） | モジュールの読み込みで落ち、`npm run generate` と単体テストが終了コード 2 で止まる | 形を直して打ち直す |
| `defineOperation` | `fields` がオブジェクトでも判別つきの union でもない | 書き方の誤り | `isFieldsShape` | 止める | 同上 | 同上 |
| `defineOperation` | `after` の対象の項目がアイテムにも結果にも無い | 反映先の書き誤り | `schemasAt` で `item.<項目>` と `result.item.<項目>` を引く | 止める | 同上 | 同上 |
| `defineOperation` | `after` の判別値の項目が `fields` の判別の鍵でない | 同上 | `fields.def.discriminator` と照らす | 止める | 同上 | 同上 |
| `defineOperation` | 読む操作が `after` を持つ | 同上 | `access === "read"` | 止める | 同上 | 同上 |
| `itemWith` | `extra` の鍵が `fields` と重なる | 書き方の誤り | 鍵の集合の交わり | 止める | 同上 | 同上 |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `FieldsShape` | 型（`z.ZodObject` か `z.ZodDiscriminatedUnion<z.ZodObject[]>`） | `operation.ts` | — |
| `AfterTarget` | 型（`{ read: string; target: string; discriminator?: string }`。`target` は `item.<項目>` か `result.item.<項目>`） | `operation.ts` | — |
| `OperationExamples` | 型（宣言は `packages/contracts/src/operation.ts` の `OperationExamples` と `AfterChange` を見る。ここには写さない）。生成した見本のうち、書いた場面だけを上書きする。`byRole` は、席の役割（`owner`・`member`）ごとの `normal` の見本である。`byProject` は、アイテムに `project_ids` を持つ一覧の操作で、プロジェクトの ID を鍵にした一覧の見本である。`after` は書いた後の読み出しの見本で、鍵は `afterSampleKey(<書き込みの操作の名前>)` か `afterSampleKey(<書き込みの操作の名前>, <判別値>)` で作る（判別値の形の作り方は [確定仕様の操作の表](../docs/specifications/contracts-and-core.md#操作の表) の `examples` の行）。`after` の値の形と、ダミーの読み出しがその中から選ぶ見本は、反映先ごとの書き込みの種類で変わる。種類は書き込みの操作全体で 1 つではなく、反映先の読み出しごとに、判別値で選んだ見本の形と反映先の項目から `afterKindOf` が行を作る（`create`）か既にある行を変える（`modify`）かを決める。そのため、同じ書き込みに両方の反映先を置ける。たとえば、元の一覧の行を変え（`modify`）、別の一覧にコピーを作る（`create`）書き込みでは、ダミーは読み出しの組ごとにそれぞれの種類で記録し、どちらの一覧を読み直しても書き込みが反映される。行を作る反映先では、作った行（一覧）か結果（1 件）の並びを置き、ダミーは記録した成功の結果の ID と同じ ID を持つ見本を選ぶ（並びの位置では選ばない）。既にある行を変える反映先では、行の ID を鍵にした表か、並びを置く。表の値は、変えた後の行（`row`）と足す行（`appended`。足す行が無ければ省く）を持ち、ダミーは記録した行の ID のキーから `row` を引く。承認の答えのように、書き込みの入力から対象の ID を取る 1 件の読み出しでは、見本を並びで置ける。このときダミーは、結果の `item` に同じ対象の ID を持つ見本を選ぶ（`afterKindOf` が `modify` を返す並び） | `operation.ts` | — |
| `OperationShape` | 型（`{ item; result; fields?; after?; reasons?; examples?; onceOnly? }`） | `marks.ts` | — |
| `ReasonDef.keepsAccess` | 型の項目（`true` だけを書く） | `reasons.ts` | 省けば偽。`role_insufficient` と、`monthly_cap_reached`・`place_not_allowed`・`inference_not_allowed`・`currency_mismatch` に付ける |

76 の操作の項目は設計文書の「操作の形の決め方」の規則で起こし、操作の定義だけに書く。入力欄を持つ操作と、その入力欄の項目の名前は次のとおりである。型と上限は書かず、生成した `packages/contracts/generated/input-fields.md` を見る。

| 操作 | 入力欄（`fields` の項目） | 照合の値・ルートの ID（`extra`） | 画面 |
| --- | --- | --- | --- |
| `organizers.create` | `project_id`・`title` | `idempotency_key` | R2 |
| `organizer_messages.create` | `kind`・`body` | `organizer_id`・`idempotency_key` | R2・R15 |
| `approvals.answer` | 判別 `answer`（`approved`・`request_changes`・`rejected`・`retry`・`finish`・`cancel`）・`reason`（`request_changes` の枝では必須、ほかの枝では任意。`approved` の枝には無い）・`drop_issues`（任意。外す課題の番号の配列） | `approval_id`・`version`・`material_digest`・`idempotency_key` | R6 |
| `questions.answer` | 判別 `mode`。`choice` の枝（選択肢のある問い）は `choice_id`（選択肢の ID。必須）と `reason`（画面の「添える文」。任意の理由）を送る。`text` の枝（選択肢の無い問い）は `text`（画面の「添える文」。回答の本文で必須）だけを送り、`choice_id` と `reason` を持たない | `question_id`・`version`・`idempotency_key` | R7 |
| `sprints.create` | `issues`（1〜20 件。課題の番号で足した分を含む）・`lanes`（`after` の順） | `project_id`・`idempotency_key` | R4 |
| `issue_candidates.list` | `query` | `project_id` | R4 |
| `users.update` | `display_name`・`locale`・`time_zone` | — | R14 |
| `delegations.create` | `client_name`・`kind`・`project_ids`・`expires_at` | `idempotency_key` | R14 |
| `teams.create`・`teams.update` | `name` | `team_id`（更新）・`version`（更新）・`idempotency_key`（作成） | R9 |
| `invitations.create` | `email`・`role` | `team_id`・`idempotency_key` | R9 |
| `seats.update` | `role` | `team_id`・`user_id`・`version` | R9 |
| `projects.create` | `name`・`primary_repository`・`sub_repositories` | `team_id`・`idempotency_key` | R10 |
| `projects.update` | `name` | `project_id`・`version` | R8 |
| `repositories.add` | `repositories` | `project_id`・`idempotency_key` | R8 |
| `project_transfers.create` | `to_team_id` | `project_id`・`version`・`idempotency_key` | R8 |
| `execution_settings.update` | `place`・`inference` | `team_id`・`version` | R11 |
| `model_keys.create` | `provider`・`key` | `team_id`・`idempotency_key` | R11 |
| `machines.create` | `name`・`max_lanes` | `team_id`・`idempotency_key` | R11 |
| `spend_caps.update` | `amount` | `team_id`・`version` | R12 |
| `audit_records.list` | `project_id`・`actor`・`entry`・`from`・`to` | `team_id` | R13 |
| `sprints.cancel` | `reason`（任意） | `sprint_id`・`version`・`idempotency_key` | R5（取り消すの確認のダイアログ） |
| `organizers.close` | `reason`（任意） | `organizer_id`・`version` | R2・R15（終えるの確認のダイアログ） |
| `organizer_messages.withdraw` | `reason`（任意） | `message_id`・`organizer_id` | R2・R15（項目のメニューの「理由を添えて取り下げる」のダイアログ） |
| `project_transfers.delete` | `reason`（任意） | `project_id`・`transfer_id` | R8（取り下げるの確認のダイアログ） |
| `projects.close` | `reason`（任意） | `project_id`・`version` | R8（閉じるの確認のダイアログ） |
| `delegations.revoke` | `reason`（任意） | `delegation_id` | R14（取り消すの確認のダイアログ） |
| `seats.delete` | `reason`（任意） | `team_id`・`user_id`・`version` | R9（外すの確認のダイアログ） |
| `invitations.delete` | `reason`（任意） | `team_id`・`invitation_id` | R9（招待を取り下げるの確認のダイアログ） |
| `machines.delete` | `removal_kind`（必須。`no_longer_used`・`compromised`）・`reason`（任意） | `team_id`・`machine_id` | R11（外すの確認のダイアログ） |
| `model_keys.delete` | `reason`（任意） | `team_id`・`model_key_id` | R11（外すの確認のダイアログ） |
| `notification_targets.delete` | `reason`（任意） | `notification_target_id` | R14（外すの確認のダイアログ） |
| `repositories.remove` | `reason`（任意） | `project_id`・`repository_id` | R8（外すの確認のダイアログ） |

`model_keys.create` の `key` は `fields` にだけあり、結果の形・見本・生成物の値には現れない（設計文書の「非機能の実現方式」のセキュリティの行）。

表の「照合の値・ルートの ID」の列は、API に送るアイテムの項目だけを書く。端末の中で送る列の件を指す識別子（`answerTag`）はアイテムに入れない。`buildItem` は、列の値を、ルートの ID（`ctx.ids`）・確定を押した時点の照合の値（`ctx.check`）・自分で作る冪等キーの 3 つからだけ組む。`answerTag` は、`buildItem` が作る `localId` から `outboxRowOf` が作る（「書き込み」の `localIdOf`）。

取り消し・解除の操作の理由（`reason`）は、api.md の「承認する以外の答えの理由」（どの入口からでも理由を添えられ、差し戻すとき以外は任意）に従う。画面は、その操作の確認のダイアログに、操作の定義の `fields` から理由の欄（任意）を置く。確認のダイアログを持たない取り下げ（`organizer_messages.withdraw`）は、受け入れ条件 5 の 1 手の取り下げでは理由を付けずに送り、項目のメニューの「理由を添えて取り下げる」から理由の欄つきで送れる。送信中の投稿を理由つきで取り下げたときは、`QueueSender.withdraw` が理由を受け、取り下げの求めと一緒に元の件（暗号化した送る列の件）に保存する。投稿の成功の後に `send.ts` が取り下げの件を組むときは、保存した理由を `buildItem` の入力欄の値（`reason`）に渡す。理由が無ければ `reason` を入れない。上の表の追加の行の項目の名前（`sprint_id` など）は、操作の形を書くときに data.md の列から起こし、この表と違えばこの表を直す。

`drop_issues` は、api.md の入出力の変わり目と execution.md の答えの段の「外す課題」のとおり、設計承認ゲートの依頼の答えにだけ添える。R6 は、承認資料が設計承認ゲートの依頼のときだけ、承認資料が対象とする課題を一覧にし、外す課題を選べる欄を出す。選べるのは承認資料が対象とする課題の番号だけである。ほかのゲートの依頼に付けたアイテムは API が 400 `item_invalid` で拒むので、画面はほかのゲートでは欄を出さず、アイテムに入れない。

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `itemWith` | zod の `extend`・`pick`・`safeExtend` | zod 4 の API を読む。`pick` は判別つきの union を受けない | 枝ごとに `extend` を掛ける形で使い、union への `pick` は使わない |
| `keepsAccessReason` | `itemReasonsOf`（`operation.ts`） | `grep -n "itemReasonsOf" packages/contracts/src` | 使う。この関数が返す理由の並びから `code` で引き、`keepsAccess` を読む |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `defineOperation` | 76 の操作が読み込みで落ちない（`screen-operations.test.ts`）。画面一覧の 76 の操作がどれも形の未定でない | `after` が判別値を持つ操作で、判別値ごとの見本がある | refinement を持つ `fields`・無い項目を指す `after`・判別の鍵でない判別値・読む操作の `after` で投げる |
| `itemWith` | 差し戻しの理由つき・理由の無い承認を通し、理由の無い差し戻しを拒む。zod・生成した JSON Schema・OpenAPI の 3 つで合否がそろう（`operations-roundtrip.test.ts`） | `extra` が空 | 鍵が重なると投げる。知らない項目を拒む |
| `keepsAccessReason` | `role_insufficient`・`monthly_cap_reached` で真 | 操作が持たない理由のコードで偽 | `not_found` と印の無い 403 で偽 |

## 生成物

満たす決定: 決定 1、受け入れ条件 24・28、I14

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `buildMcpTools` | `packages/contracts/scripts/artifacts.ts` | 変更 | `(ops: readonly OperationDef[], schemas: JsonSchemaDoc) => McpToolDoc[]` | 入力の `items` の要素に、同じ操作のアイテムの JSON Schema（`$defs["<操作>.item"]` を `#/properties/items/items` へ付け替えたもの）を置く |
| `examplesOf` | 同上 | 変更 | `(op: OperationDef) => ExampleSet` | 今の 3 つの場面に `byRole` と `after` を足して返す。行を作る書き込みでは、成功の結果の見本を `AFTER_ROWS` 件、ID を分けて順に作る。既にある行を変える書き込み（`organizer_messages.withdraw` など）では、その一覧に現れうる行（`normal` の行と、行を作る書き込みの `AFTER_ROWS` 件の行）ごとに、変えた後の行（取り下げなら `withdrawn_at` の付いた元の項目）と足す行（取り下げなら取り下げの項目）の見本を、行の ID を鍵にして作る。アイテムに `project_ids` を持つ一覧の操作では、`projects.list` の `normal` の見本のプロジェクトごとに `byProject` の見本を作る |
| `buildDummy` | 同上 | 変更 | `(op: OperationDef) => DummyDoc \| null` | `byRole`・`after`・`byProject` を持つダミーを作る |
| `checkExamples` | 同上 | 変更 | `(ops: readonly OperationDef[]) => ExampleProblem[]` | `byRole.owner`・`byRole.member`・`after.*`・`byProject.*` の見本も、結果の形と値の決まりで照らす。`byProject` の各行の `project_id` が鍵と同じかも照らす |
| `checkAfter` | 同上 | 新設 | `(ops: readonly OperationDef[]) => ExampleProblem[]` | `after` の読み出しの操作が表にあり、判別値の枝ごとに読み出しの側に書いた後の見本があるかを照らす。行を作る書き込みの成功の結果の k 件目と、読み出しの側の書いた後の見本の k 件目が同じ ID を持つかも照らす（設計文書の「ダミーのクエリパラメータ」の `AFTER_ROWS`）。既にある行を変える書き込みでは、見本の鍵が、その一覧に現れうる行の ID とそろうかと、取り下げの足す行が鍵の行の ID を指すかを照らす |
| `buildInputFields` | 同上 | 新設 | `(ops: readonly OperationDef[]) => string` | `fields` を持つ操作ごとに、入力欄・型・必須・上限の Markdown の表を作る |
| `operationFiles` | `packages/contracts/scripts/generate.ts` | 変更 | `(ops: readonly OperationDef[]) => Promise<Array<[string, string]>>` | `checkAfter` の問題も生成を止める問題に足し、`input-fields.md` を書く |

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `checkExamples` | 書いた後の見本・役割の見本が結果の形に合わない、作り物でない値を持つ | 見本の書き誤り | `resultSchemaOf(op).safeParse`・`leafProblems` | 呼び出し元へ返す | `npm run generate` が問題の操作と場面を 10 件まで出し、何も書かずに終了コード 2 | 見本を直して打ち直す |
| `checkAfter` | `after` の読み出しの操作が表に無い。判別値のどれかに書いた後の見本が無い | 反映先か見本の書き漏れ | 操作の表の名前の引き当てと、判別の union の枝の値 | 呼び出し元へ返す | 同上 | 同上 |
| `buildInputFields` | 型が表に出せない（`z.custom` など） | 形の書き方 | 型の種類の分岐の既定 | 止める（`GenerateError`） | 同上 | 形を直す |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `checkAfter` | `checkExamples`・`operationByName` | `grep -n "export function" packages/contracts/scripts/artifacts.ts` | `ExampleProblem` の形と問題の出し方は使う。操作をまたぐ照らしは `checkExamples` に無いので作る |
| `buildInputFields` | `toSchema`（JSON Schema への変換） | `packages/contracts/scripts/artifacts.ts` を読む | 使う。`fields` の JSON Schema から型・必須・上限を読み、表にする |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `buildMcpTools` | 形を書いた操作と重なる 44 のツール（今の `mcp-tools.json` にあるもの）の `items` の要素が HTTP のアイテムの JSON Schema と一致し、必須の ID の無い入力を MCP の形も zod も拒む（`artifacts.test.ts`） | 形の未定の操作は今の `{ not: {} }` のまま | — |
| `checkExamples` | 今の反例に加え、`after` と `byRole` の見本も照らす | — | `example.com` 以外のメール・形に合わない書いた後の見本を問題にする |
| `checkAfter` | `approvals.answer` の判別の枝のすべての答えの語に見本がそろうと問題が無い。テストは、要る見本の集合を `ndfAnswerWord` と `approvals.answer` の `fields` の判別の枝から導き、答えの数や値を手で書かない | 判別値を持たない操作。k 件目の書き込みの成功の結果と読み出しの側の k 件目の行の ID が合う | 導いた集合から答えを 1 つずつ消すと、それぞれ問題になる。無い読み出しを指すと問題になる。k 件目の ID が食い違うと問題になる |
| `buildInputFields` | 差し戻しの理由の上限が表に出る | union の枝ごとの必須 | 表に出せない型で投げる |

## 送信の口

満たす決定: 決定 2、受け入れ条件 12・20、設計文書の「本番の mode の API の出所」

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createGuardedSender` | `apps/web/src/offline/api-transport.ts` | 新設 | `(d: GuardedDeps) => ApiSender` | fetch の直前に、サインインの錠の中で、送ってよいセッションかを確かめる照合の関数（場面ごとの中身は下の表）を呼ぶ。外れたら fetch を呼ばずに `aborted` を返す。通ったら送り、応答の HTTP のステータスコード・`Date`・`Retry-After` を拾う |
| `createApiSender` | 同上 | 変更 | `(d: SenderDeps) => ApiSender` | 今の `check` を照合の関数として `createGuardedSender` に渡すだけにする |
| `apiSessionOf` | `apps/web/src/app/boot.ts` | 新設 | `(auth: AuthClient) => () => Promise<ApiSession \| null>` | 呼ぶたびに `getUser` を読み、期限の切れていない利用者の token とセッションの指紋を返す |
| `boot` | 同上 | 変更 | `(deps: BootDeps) => Promise<BootState>` | `ready` に `api: { baseUrl, session, opened }` を足す。`fetchSelf` と 401 の判定は変えない |
| `senderFor` | `apps/web/src/app/compose.ts` | 新設 | `(scene: SenderScene, d: SenderSceneDeps) => ApiSender` | 場面（ログインの切り替えの前・切り替えの後で端末のデータあり・切り替えの後で端末のデータベースを開けない・ダミー。ログインの切り替えは設計文書の「用語」の表）に合う照合の関数を選んで送信の口を作る |

- `createGuardedSender`
  - 事前条件: `d.session()` は token の取り直しを済ませて返す
  - 事後条件: 返す `ApiReply` の `response` は `createOperationClient` で 1 度だけ検証した `CallResult` を持つ
  - 副作用: ネットワーク（`d.fetch`）。Web Locks の `SIGNIN_LOCK` を照合と fetch の開始の間だけ持つ
- `apiSessionOf`
  - 事後条件: 指紋は `sessionFingerprint(sub, origin_jti)` で、`origin_jti` は access token の claim から読む（署名は検証しない。API が検証する）

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `createGuardedSender` | 照合が外れる | 別のセッションに替わった・token が無い・期限切れ・フラグがある | 照合の関数 | 呼び出し元へ返す（`aborted`・`session`） | 画面は結果を出さず、今のセッションの状態に従う。切り替えの前は `relogin` でサインインへ | 送っていないので送り直さない |
| `createGuardedSender` | fetch か本文の読み取りの失敗 | 通信の失敗 | fetch の例外 | 呼び出し元へ返す（`network`） | 読み書きが「確定したか分からない」か「読み直せませんでした」 | 読み書きが判断する |
| `createGuardedSender` | 操作の表に無い名前 | 呼び手の誤り | `createOperationClient` の `TypeError` | 止める（投げ直す） | 開発の誤りとして共通のエラー | 型の絞りで先に落ちる |
| `apiSessionOf` | `access_token` の claim を読めない | 形の違う token | JSON の解析 | 既定値で続ける（`null` を返す） | 送らずにサインインへ | 再サインインで直る |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `GuardedDeps` | 型（`{ baseUrl; fetch; ops?; session: () => Promise<ApiSession \| null>; check: (call: ApiCall, owner: SessionOwner) => Promise<Abort \| null> }`） | `api-transport.ts` | — |
| `ApiSession` | 型（`{ accessToken: string } & SessionOwner`） | `api-transport.ts` | — |
| `SenderScene` | 型（`"before-switch" \| "device" \| "no-device" \| "dummy"`） | `compose.ts` | — |
| `BootState.ready.api` | 型（`{ baseUrl: string; session: () => Promise<ApiSession \| null>; opened: SessionOwner }`。`opened` は `ready` を返したときのセッション） | `boot.ts` | — |

場面ごとの照合の関数は次のとおりである。どれも `owner`（送るセッション）が `opened`（画面を開いたセッション）と違えば `session` を返す。

| 場面 | 照合の関数が見るもの |
| --- | --- |
| `before-switch` | `session()` が `null` でないこと |
| `device` | 今の `check`（端末の鍵・ログインの行・メモリのセッション・送る列の件・期限・時刻の新しさ） |
| `no-device` | サインアウトの途中のフラグ（`localStorage`）が無く、#196 が作る起動の処理がメモリに持つセッションの指紋が、`opened` と同じこと |
| `dummy` | ダミーのセッションが `opened` と同じこと（`before-switch` と同じ関数をダミーのセッションで使う） |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `createGuardedSender` | `createApiSender` の `guarded`・`httpTransport` | `apps/web/src/offline/api-transport.ts` を読む | 中身を切り出して使う。`createApiSender` はこの関数を呼ぶ形にする |
| `apiSessionOf` | `sessionFingerprint`（`login-store.ts`） | `grep -n "export" apps/web/src/offline/login-store.ts` | 使う |
| `senderFor` | `createApiSender` | 同上 | `device` の場面で使う |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `createGuardedSender` | 照合を通ると、解析済みの結果と `Date`・`Retry-After`・`owner` を返す（`apps/web/test/offline/api-transport.test.ts`） | `Retry-After` と `Date` が無い応答で `null` | 照合が外れると fetch を呼ばない。fetch の例外で `network` |
| `apiSessionOf` | 期限内の利用者の token と指紋を返す（`boot.test.ts`） | 期限ちょうど | 利用者が無い・期限切れで `null` |
| `senderFor` | 切り替えの前に別の指紋の token を返されると fetch を呼ばない（`compose.test.ts`）。`Authorization` が画面を開いたセッションの token になる | — | token が `null` で fetch を呼ばない |

## ルートごとのクライアント

満たす決定: 決定 2、受け入れ条件 26・17、I14

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `routeClientOf` | `apps/web/src/app/operations.ts` | 新設 | `<R extends RouteId>(route: R, send: ApiSender) => RouteClient<R>` | 送信の口を、`ROUTE_OPERATIONS[R]` の名前だけを受ける型に絞って返す |
| `frameClientOf` | 同上 | 新設 | `(send: ApiSender) => RouteClient<"frame">` | 枠の 4 つの操作だけを受けるクライアントを返す |
| `createScreenIo` | 同上 | 新設 | `(d: ScreenIoDeps) => ScreenIo` | 画面の読み書きが使う口（時刻の読み出し・端末のデータの入口・つながり・認証の扱い）を 1 つにまとめる |
| `roleFor` | 同上 | 新設 | `(route: RouteId, params: RouteParams, teams: TeamsRead, project: ProjectRead \| null) => "owner" \| "member" \| "unknown"` | 対象のチームの行の `my_role` を返す。対象の行を読むまでと読めないときは `unknown` |

- `routeClientOf`
  - 事後条件: 型 `RouteClient<R>` の `call` は `N extends (typeof ROUTE_OPERATIONS)[R][number]` だけを受け、`ApiReply` の `result` を `CallResult<OpNamed<N>>` に絞って返す
- `createScreenIo`
  - 事後条件: `ScreenIo.device` は端末のデータを使えるときだけ値を持つ。`ScreenIo.readTime` は `resend-time.ts` の `readApiTime` に送信の口を渡した関数で、画面は送信の口を持たない

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `routeClientOf` | 表の外の名前で呼ぶ | 画面の誤り | 型検査（`npm run check`）。実行の時は `ROUTE_OPERATIONS` の照合で `TypeError` | 止める | 型検査が落ちる | 画面を直す |
| `roleFor` | `teams.list` の対象の行が全ページに無い | 割り当ての外か読めない | ページを読み終えた結果 | 既定値で続ける（`unknown`） | 持ち主向けの操作を出さない | 次の読み直しで決まる |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `FRAME_OPERATIONS` | 定数 | `operations.ts` | `["waiting_counts.get", "organizers.list", "teams.list", "projects.list"]` |
| `ScreenIo` | 型（`{ online(): boolean; readTime(): Promise<TimeRead \| null>; device: ScreenDevice \| null; auth: ScreenAuth; clock: Clock }`） | `operations.ts` | — |
| `ScreenAuth` | 型（`{ current(): SessionOwner \| null; isCurrent(owner): Promise<boolean>; refresh(): Promise<boolean>; signin(returnTo: string): Promise<void>; sessionEnded(owner): Promise<void> }`） | `operations.ts` | — |

`roleFor` の対象のチームは、R8 では `projects.get` の結果の `team_id`、R9〜R13 ではルートの `teamId` である。ほかのルートは `unknown` を返し、役割で出し分けない。

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `routeClientOf`・`frameClientOf` | `createOperationClient` の型 `OperationClient`・`ROUTE_OPERATIONS` | `packages/contracts/src/client.ts` と `apps/web/src/routes/route-operations.generated.ts` を読む | 型の `OpNamed` の考え方と `ROUTE_OPERATIONS` を使う。送信は `ApiSender` に任せ、クライアントを作り直さない |
| `createScreenIo` | `DEVICE_PARTS`・`createConnectivity` | `apps/web/src/app/device.ts` を読む | 使う。口をまとめるだけで、部品は作らない |
| `roleFor` | `teams.list` の `my_role`（操作の形） | 設計文書の「操作の形の決め方」の席の役割の行 | 使う。`seats.list` の役割は使わない |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `routeClientOf` | 表の名前で呼べる（`route-client.test.ts`） | — | 表の外の名前を `// @ts-expect-error` で拒む。F1〜F20・F24・F25 がそれぞれ 1 つ以上のルートの操作に対応する |
| `roleFor` | R8 は割り当て先のチームの役割、R9〜R13 はルートの `teamId` の役割 | 前に開いたチームと対象のチームの役割が違う | 対象の行を読む前・読めないときに `unknown` |

## 読み出し

満たす決定: 決定 3、受け入れ条件 1・2・7・8、Value 9（プロジェクトは割り当てられたチームにだけ見せる）

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `useScreenRead` | `apps/web/src/screens/shared/read.ts` | 新設 | `<R extends RouteId, T>(spec: ReadSpec<R, T>, client: RouteClient<R>, io: ScreenIo) => ReadState<T>` | 写しがあれば先に返し、裏で読み直した結果を状態に分け、判定を通ったものだけを表示に反映する |
| `classifyRead` | 同上 | 新設 | `(reply: ApiReply, verb: "get" \| "list") => ReadVerdict` | 応答を行あり・空・エラー・見つからない・認証・送っていないに分ける |
| `toScreenRead` | 同上 | 新設 | `(spec: ReadSpec, results: ReadResults) => Extract<ScreenRead, { kind: "ok" }>` | 1 つの画面の読み出しの結果を、「写しへ置く単位」の種類と対象の ID の組に組む |
| `mergePage` | 同上 | 新設 | `(prev: unknown[], page: unknown[], order: "append" \| "prepend", limit: number \| undefined) => unknown[]` | 続きのページを並びの順を保って足し、上限を超えた最も古い行を落とす |
| `handleAuthReply` | 同上 | 新設 | `(reply: ApiReply, auth: ScreenAuth, returnTo: string) => Promise<"retry" \| "signin" \| "ignored">` | 401 の `unauthorized` と `session_ended` を、送ったセッションが現行かで分けて扱う |
| `createMemoryHold` | 同上 | 新設 | `(d: { generation: AuthzGeneration; refresh: () => Promise<ProjectsCheck>; visibility: Pick<Document, "addEventListener" \| "visibilityState"> }) => MemoryHold` | 端末のデータを使えないときの、メモリだけの保留と、ほかのタブへの確かめ直しの合図。合図は `localStorage` の失効の世代（`nd-authz-gen`）を進めるだけで、プロジェクトの ID もアイテムも流さない。世代の変化を受けたタブは、表示中のすべてのプロジェクトを保留し、自分のセッションの `refresh`（`projects.list` の全ページ）で確かめる。フォーカスが戻ったときにも確かめ直す。読み出しの 404 と書き込みの拒否の両方がこれを呼ぶ |

- `useScreenRead`
  - 事前条件: `spec` は「写しへ置く単位」の表に行のある条件だけを `snapshotTarget` に持つ
  - 事後条件: 表示を書き換えるのは、`apply` が `shown` を返したときか、端末のデータを使えないときに `localStorage` の失効の世代とセッションが送る前と同じで、対象の最後に反映した送信の順番より後に送った応答のときだけである。書き換えは `flushSync` の中で行い、値に判定の認可の世代を付ける。描くたびに `getSnapshot` で `localStorage` の世代を直に読み、値の世代より新しいか、世代を読めなければ、プロジェクトに属する値を描かずに保留の表示を出す
  - 副作用: ネットワーク（クライアント）。端末のデータを使えるときは `ScreenDevice` を通して IndexedDB を書く。画面を離れると `AbortSignal` で読み直しを止める
- `createMemoryHold`
  - 副作用: `localStorage` の `nd-authz-gen` を進め、`storage` イベントを購読する。タブの間で、世代の数のほかに何も渡さない

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `useScreenRead` | 5xx・通信の失敗 | API・回線 | `classifyRead` | 既定値で続ける（写しを残す） | 写しの上に「読み直せませんでした（時刻）」。写しが無ければエラーと「もう一度」 | 「もう一度」で読み直せる |
| `useScreenRead` | アイテムの 404（端末のデータあり） | 消えた・割り当ての外 | `classifyRead` | そろえ方へ `missing` で渡す | 「見つからないか、見る権限がありません」 | そろえ方が保留と読み直しを行う |
| `useScreenRead` | アイテムの 404（端末のデータ無し。`ScreenIo.device` が `null`） | 同上 | `classifyRead` | `createMemoryHold` の `hold(projectId)` へ渡す。書き込みの拒否と同じメモリの保留で、同じ利用者のほかのタブにも知らせる | 同上。そのプロジェクトのほかの画面・一覧の行・件数も保留の間は出さない | `projects.list` の全ページの読み直しで解くか消す。フォーカスが戻ったときにも確かめ直す |
| `useScreenRead` | 応答が届いたときにセッションが違う | アカウントの切り替え | `apply` か、メモリの照合 | 出さない | 今のセッションの状態に従う | 読み直さない |
| `useScreenRead` | 失効が先に反映された | 別のタブの失効 | `apply` の `judgeVisibility` が `drop`・`hold` | 出さない | 保留の表示 | そろえ方の読み直しを待つ |
| `useScreenRead` | 後に送った読み出しが先に反映された | 応答の順の入れ替わり | `apply` が `dropped`（写しの置き換えが古い番号で `null`、または新しい削除の印）。端末のデータ無しでは、対象ごとの最後に反映した送信の順番 | 出さない | 写しかメモリに残った新しい値、または「見つからないか、見る権限がありません」 | — |
| `useScreenRead` | 応答が結果の形に合わない | API の誤り | `createOperationClient` の `response_invalid` | エラーと同じに扱う | エラーと「もう一度」 | 再試行できる |
| `useScreenRead` | 送っていない（`aborted`） | 照合が外れた | `classifyRead` | 何もしない | 今のセッションの状態に従う | — |
| `handleAuthReply` | トークンを取り直せない | ログインのキャッシュが無い | `auth.refresh()` が偽 | 呼び出し元へ返す（`signin`） | 開いていた画面を戻り先にしてサインインへ | サインインの後に戻る |
| `createMemoryHold` | `projects.list` の途中のページで失敗 | 回線 | 全ページの読み出し | 保留を続ける | 読み直しを待つ表示のまま | 次の読み直しで解ける |

### 処理の手順

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `useScreenRead` | 端末のデータあり・写しあり・つながっている | 写しを `rows`（`stale: true`）で出し、裏で読み直す |
| `useScreenRead` | 端末のデータあり・写し無し・つながっている | `loading` の後に読み直しの結果 |
| `useScreenRead` | 端末のデータあり・つながっていない・「読める」ルート | `offline`（写しか空の状態） |
| `useScreenRead` | つながっていない・「読めない」ルート・表示中の値あり | メモリの値のまま `offline`（写しに足さない） |
| `useScreenRead` | つながっていない・「読めない」ルート・表示中の値無し | `offline`（「つながると読めます」） |
| `useScreenRead` | 端末のデータ無し | 写しを使わず、つながっているときだけ読む。つながっていなければ「つながると読めます」 |
| `classifyRead` | `response`・200・成功・一覧が 0 件 | `empty` |
| `classifyRead` | `response`・200・アイテムの 404 | `notFound` |
| `classifyRead` | `response`・401 | `auth` |
| `classifyRead` | `response`・5xx か `response_invalid`、または `network` | `error` |
| `handleAuthReply` | `unauthorized`・送ったセッションが現行 | トークンを取り直し、取れれば `retry`、取れなければ `signin` |
| `handleAuthReply` | `session_ended`・(i) フラグが無くログインのキャッシュの指紋が送ったセッションと同じか、(ii) フラグの指紋が送ったセッションと同じ（設計文書の「送った後の 401」） | `auth.sessionEnded(owner)`（サインアウトの手順は #4 と #196 の起動が持つ） |
| `handleAuthReply` | 送ったセッションが現行でない（(iii)。(i) と (ii) のどちらでもない） | `ignored`。送ったセッションの token と表示だけを捨てる |

- 繰り返しの終わる条件: 続きのページは `next_cursor` が `null` になるまで読む。途中で失敗したら、その一覧を `ScreenRead.lists` に入れない
- 計算量の注意: `mergePage` は件数の上限（会話は 200 件）までの配列の連結で、ページごとに 1 回だけ呼ぶ

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `ReadSpec` | 型（`{ reads: { op; items; pages?: "all" \| "first" }[]; snapshot?: { kind: SnapshotKind; targetId: string }; listScope?: { kind: SnapshotKind; projectId: string }; order?: "append" \| "prepend"; perProject?: boolean }`） | `read.ts` | — |
| `ReadState<T>` | 型（`loading`・`rows`（`value`・`stale`・`failedAt`・`unreadProjects`（`perProject` のときだけ）・`generation`）・`empty`・`error`・`notFound`・`offline`（`value \| null`）・`held`） | `read.ts` | — |
| `ReadTicket` | 型（`{ fetchSeq: number; generation: number; owner: SessionOwner }`。端末のデータを使えないときは `{ generation: number; owner }`。`generation` は送る前に読んだ `localStorage` の失効の世代） | `sync.ts` と `read.ts` | — |
| `AUTHZ_POLL_MS` | 定数 | `read.ts` | 1,000（画面が見えている間に世代を確かめる間隔。表示中の DOM を保留へ切り替えるまでの最大の遅れ） |
| `AuthzGeneration` | 型（`{ read(): number \| null; bump(): void; subscribe(cb: () => void): () => void }`。`read` は `localStorage` の `nd-authz-gen` を同期で読む。キーが無ければ 0 を返す（新しい端末・初回の起動）。`null` を返すのは、`localStorage` が例外を投げるか、値が 0 以上の整数でない（壊れている）ときだけである。`subscribe` は `storage` イベント・`AUTHZ_POLL_MS` ごとの確かめ（画面が見えている間）・`visibilitychange`・`focus` を購読し、世代が変わったときだけ呼ぶ） | `read.ts` | — |

「写しへ置く単位」の表の条件は、`ReadSpec` の `snapshot.targetId`（`all`・`sprint:<ID>`・`waiting:<ID>`・`stopped-mine:<ID>`・`project:<ID>`・`running:<ID>`）に入れる。R16 の節の読み出しは、設計文書の「オンラインの空と見つからないの出し方」の R16 の手順で、プロジェクトごとのアイテムで送る。`ReadSpec` の `perProject: true` がこの手順を選び、`useScreenRead` は `projects.list` の全ページで今見られるプロジェクトを決めてから、プロジェクトごとのアイテムを 1 つのリクエストに入れる。各アイテムは、承認済みの一覧の入力に合わせ、そのプロジェクト 1 つだけを入れた `project_ids` を持つ。続きのページのアイテムも、同じ `project_ids` と条件に `cursor` を足す。要求全体が 5xx か通信の失敗になったら、プロジェクトごとのリクエストに分けて送り直す。要求全体の 429 は分けず、`resendWaitMs`（`Retry-After` か `retryUntilFrom` の既定の待ち）の後に同じリクエストを 1 回送る。結果は、プロジェクトごとに成功・404・一時的な失敗に分け、成功したプロジェクトの写しだけを置き換える。一時的な失敗が 1 つでもあれば、`projects.list` を全ページ読み直し、今も返るプロジェクトだけを `ReadState.rows.unreadProjects` の数に入れ、その行を前の写しから出す。返らなかったプロジェクトは数えず、`missing` として渡す。読み直しを読み切れなければ、一時的な失敗のプロジェクトを数にも行にも入れない。設計文書の「写しへ置く単位」の表で「全件の確認」を「しない」とした一覧は、その条件の写しを読み切った一覧で置き換えるだけで、`ScreenRead.lists` には入れない。「する」の一覧（R3 の `sprints.list`）だけが、`lists` に `{ kind: "sprint", projectId }` を入れ、`cache-store.ts` の `recordList` が返らなかった詳細に削除の印を付ける。設計文書のこの表は、この設計の実装では変えない。

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 画面の読み出しの反映と、別のタブの失効の書き込み | 見える対象の記録と写し・DOM・`localStorage` の失効の世代 | `withAuthzLock("shared")` の中で判定し、`flushSync` で React の状態を更新して DOM への反映を終えてからロックを放す。失効は同じ名前の排他ロックの中で、保留を保存した後に `localStorage` の失効の世代を進める。進めるのは、新しく失効したか保留に足したプロジェクトがあるときだけで、見える対象の記録にも同じトランザクションで反映した世代を書く（設計文書の「世代を進める条件」「世代の記録」）。書き手のタブのメモリだけを進めても、ほかのタブの `useSyncExternalStore` が読む値は変わらないためである。画面の部品は、`getSnapshot` で `localStorage` の世代を描くたびに直に読み、値に付いた世代より新しければ保留の表示を描いて確かめ直す。確かめ直しは、記録の世代が今の世代以上なら記録に `judgeVisibility` を掛け、古いか読めなければ `projects.list` を全ページ読み直すまで保留する。既に描いた DOM は、`subscribe` のきっかけ（`storage` イベント・`AUTHZ_POLL_MS` の確かめ・見える状態に戻ったとき）で `flushSync` で保留の表示へ切り替える。世代を読めなければ保留の表示を描く | 反映しなかった応答は捨て、次の読み直しで取り直す |
| 同じ操作とアイテムの組の読み出し | リクエスト | 鍵（操作の名前とアイテムの JSON）ごとに、進行中の `Promise` を 1 つだけ持つ | 画面を離れたら `AbortSignal` で止める |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `useScreenRead` | TanStack Query・SWR | 設計文書の決定 3 と LIB2・LIB3 | 使えない（決定 3） |
| `classifyRead` | `classifyResult`（`send.ts`） | `apps/web/src/offline/send.ts` を読む | 使えない。送る列の書き込みの判定で、読み出しの空と 404 を分けない |
| `toScreenRead` | `snapshotKindOf`（`snapshot-kinds.ts`） | `grep -n "export" apps/web/src/offline/snapshot-kinds.ts` | 使う |
| `mergePage` | `cache-store.ts` の上限の扱い | `apps/web/src/offline/cache-store.ts` を読む | 使えない。保存の時の上限で、ページの足し方を持たない |
| `handleAuthReply` | `boot.ts` の 401 の判定 | `apps/web/src/app/boot.ts` を読む | 使えない。起動の 1 回だけの判定で、送ったセッションを見ない |
| `createMemoryHold` | `held-store.ts`・`revocation.ts` の `holdDenied` | `grep -n "export" apps/web/src/offline/revocation.ts` | 使えない。どちらも IndexedDB に書く |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `useScreenRead` | 写しを先に出し、読み直しで置き換える（`read.test.tsx`）。`slow` で写しを出したまま読む | 端末のデータを使えない値を渡すと、写しを使わずにつながっているときだけ読む。端末のデータを使えないときの 404 で、メモリの保留へ渡し、ほかのタブも合図で保留する | 先に送った読み出しの 200 が失効の後に届いても出さない（失効の排他ロックの前後で DOM を観測する）。別のアカウントの後に届いた応答を出さない。新しい読み直しが依頼の削除を反映した後に、古い 200 が届いても依頼を戻さない。タブ間の知らせ（`storage` イベントと `notify`）を遅らせても、別のタブが失効を書いた後の応答と描き直しで承認資料を出さない（2 つのタブを開く e2e で、知らせの配送を遅らせる）。`localStorage` が例外を投げるか値が壊れていると、プロジェクトに属する値を描かない。`nd-authz-gen` が無いときは世代 0 として値を描く。メモリの保留が世代だけを進めたとき、端末のデータを使える別のタブは、記録の世代が古いので保留し、`projects.list` を読み直すまで資料を出さない。`storage` イベントを遅らせて再描画を起こさない状態で、既に描いた承認資料が `AUTHZ_POLL_MS` の確かめで DOM から消える |
| `classifyRead` | 一覧の 0 件で `empty`、1 件の読み出しの 404 で `notFound` | — | `response_invalid` と `network` で `error`、`aborted` で何もしない |
| `toScreenRead` | R5 の 3 つの操作が `sprint` の 1 件にそろう | 1 つだけ読めないとその部分を前の値のまま | R16 のプロジェクトごとの承認待ちと R5 の絞った承認待ちが別の写しになる |
| `useScreenRead`（`perProject`） | プロジェクトごとのアイテム（`project_ids` にプロジェクト 1 つ）の結果から、成功の行だけを出し、404 を数えない。続きのページも同じ `project_ids` で読む | 要求全体の 503 でプロジェクトごとのリクエストに分け、`projects.list` の読み直しで今も返る失敗したプロジェクトだけを数える。要求全体の 429 では分けず、待ってから同じリクエストを 1 回送る | `projects.list` を読み切れないと数を出さない。503 の後の読み直しで返らないプロジェクトの写しの行を出さない |
| `mergePage` | 会話は先頭に、進捗の事象は末尾に足す | 200 件を超えたら最も古い行を落とす | 途中のページまでの一覧を `lists` に入れない |
| `handleAuthReply` | 現行の `unauthorized` で取り直す | — | 前のセッションの `session_ended` で今のセッションからサインアウトさせない |
| `createMemoryHold` | 合図を受けたタブが表示中のプロジェクトを保留し、自分のセッションで `projects.list` を全ページ読んで、返ったものだけ解く | 返らなければ表示を消す。フォーカスが戻ると確かめ直す | タブの間にプロジェクトの ID とアイテムを流さない（`localStorage` と `storage` イベントの中身を見る）。途中のページの失敗で保留を続ける |

## そろえ方

満たす決定: 決定 3、受け入れ条件 2、Value 9、設計文書の「読み出しの番号とセッション」「直に送った書き込みの拒否」

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createSync` | `apps/web/src/offline/sync.ts` | 変更 | `(d: SyncDeps) => Sync`。`Sync` に `begin`・`apply`・`deny` を足す | 画面の読み出しを、つながったときのそろえ方の段 3〜5（見ている画面の読み直し・一覧の読み直し・消えたものを消す）と同じ処理で受ける。直の送信の拒否を、段 2（確定待ちとキャッシュを送る）の送信が 403・404 を受けたときと同じ処理で受ける。段の番号は設計文書の「用語」の表にある |
| `Sync.begin` | 同上 | 新設 | `() => Promise<ReadTicket \| null>` | 送る前に番号（`nextSeq`）と今のセッションを取る。端末のデータの持ち主（データベースのデータを持つ 1 人の利用者。席の役割の持ち主とは別）が無ければ `null` |
| `Sync.apply` | 同上 | 新設 | `(ticket: ReadTicket, read: Extract<ScreenRead, { kind: "ok" }>, targets: Target[], show: () => void) => Promise<"shown" \| "dropped" \| "held" \| "session">` | 番号で写しを置き換え、一覧を記録し、404 を扱った後、共有ロックの中でセッションと `judgeVisibility` を確かめて `show` を同期で呼ぶ |
| `Sync.deny` | 同上 | 新設 | `(ticket: ReadTicket, projectId: string) => Promise<"held" \| "memory" \| "session">` | そのプロジェクトを保留の並びに足し、保存できたと確かめてから、全タブを保留し、`projects.list` を全ページ読み直す。競合のやり直しの上限ではメモリの保留に切り替える。セッションが替わったら何もしない |
| `missing`（`sync.ts` の内側の関数） | 同上 | 変更 | `(owner, target, seq) => Promise<"held" \| "memory" \| "dropped" \| "session">` | 段 5 の 404 を受ける。`prepareGone` が `null`（保存済みの行より古い 404）なら何も書かずに `dropped`。今の 404 なら `holdDenied` に削除の印と保留を渡し、結果を `deny` と同じく分ける。`stale` なら `prepareGuard` と `prepareGone` からやり直し（`DENY_RETRY` 回まで）、やり直しで `null` なら `dropped`。保存を確かめた後か、メモリの保留に切り替えた後にだけ `refresh` を始める。`session` では `refresh` を始めない |
| `holdDenied` | `apps/web/src/offline/revocation.ts` | 変更 | `(guard: Guard, o: {…}) => Promise<"held" \| "stale" \| "session">` | 保留の書き込みは今の処理のまま行う。`commitGuarded` の結果は `committed` と `stale` の 2 つだけなので、次のように変換して返す。`committed` は `held` にし、新しく保留に足したプロジェクトがあるときだけ、`localStorage` の失効の世代（`nd-authz-gen`）を排他ロックの中で進める。既に保留の並びにあるプロジェクトを足し直しただけなら進めない。`stale` は、`prepareGuard(guard.db, guard.owner)` で読み直し、`null` か、`keys.ownerTag` かログインの行の `fingerprintTag` が `guard` と違えば `session`、どちらも同じなら `stale` にする。ログインの行の IV と暗号文は照らさない（同じセッションの token の取り直しが行を暗号化し直すため）。これまでは結果を返さずに戻っていた |
| `applyRevocation` | `apps/web/src/offline/revocation.ts` | 変更 | 今のまま | 保存の前と後の見られるプロジェクトの集合と保留の並びを比べ、外れたか足したプロジェクトがあるときだけ、見える対象の記録に新しい世代を書き、保存の後に `nd-authz-gen` を進める。許す集合が同じ定期の確かめでは進めない |
| `createDeviceView` | `apps/web/src/app/device-view.ts` | 変更 | `(d: DeviceViewDeps) => DeviceView`。`DeviceView` に `screen: ScreenDevice` を足す | 画面の読み書きに、`begin`・`apply`・`deny`・写しの読み出し・`press` を渡す |
| `createReaders` | `apps/web/src/app/device.ts` | 新設 | `(send: ApiSender) => SyncReaders` | 段 1（見られるプロジェクトを確かめる）と段 3〜5 の読み出しを、ルートごとのクライアントの読み出しで作る |

- `Sync.deny`
  - 事後条件: `"held"` を返すのは、保留を端末のデータベースに保存できたと確かめた後だけである。`DENY_RETRY`（3）回やり直しても競合したら、`createMemoryHold` の保留と合図に切り替えて `"memory"` を返す。どちらの場合も、`projects.list` の読み直しは保留が済んだ後に始める。`holdDenied` が `session` を返したら、保留も読み直しもせず `"session"` を返す。前のセッションで受けた拒否を、切り替え先のセッションの表示へ反映しない
- `Sync.apply`
  - 事前条件: `ticket` は `begin` が返した値で、`read` はその後に送った読み出しの結果である
  - 事後条件: 写しの書き込みは `reload` と同じ `replace`・`recordList`・`missing` を通る。写しの置き換えが古い番号で退けられた応答では `show` を呼ばない。`show` はロックの内側で、判定の後に 1 回だけ呼ばれるか、呼ばれない。`show` は `flushSync` で DOM への反映を終えてから戻り、ロックはその後に放す
  - 副作用: IndexedDB の写しと見える対象の記録。Web Locks の `nd-authz`

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `Sync.apply` | 端末のデータの持ち主の照合が外れる | 別のタブのサインアウトか切り替え | `prepareGuard` が `null` | 呼び出し元へ返す（`session`） | 出さない | 何も書かない |
| `Sync.apply` | 番号が保存済みより古い。対象により新しい削除の印がある | 遅れた応答 | `prepareReplace` が `null`・削除の印の番号 | 書かず、`show` も呼ばずに `dropped` を返す。保存の採否と表示の採否をそろえ、`judgeVisibility` には進まない | 写しに残った新しい値か、削除の印のとおり「見つからないか、見る権限がありません」 | — |
| `Sync.deny`・`missing` | 保留の書き込みが競合した | 段 1 の定期の確かめなど、同じ持ち主の別の書き込みが先に入った | `holdDenied` が `stale`（`prepareGuard` で読み直して、利用者とセッションが同じ） | 同じセッションのまま書き込みをやり直す（`DENY_RETRY` 回まで）。`missing` は削除の印の書き込みから作り直す | 保留の表示 | 上限に達したら、メモリの保留と合図に切り替えてほかのタブにも確かめ直させ、そのうえで読み直す |
| `Sync.deny`・`missing` | セッションが替わった | 別のタブのサインアウトか切り替え | `holdDenied` が `session`（`prepareGuard` が `null` か、利用者かセッションが違う） | 何もしない。前のセッションの拒否を今のセッションへ引き継がず、保留も読み直しもしない | 今のセッションの状態に従う | — |
| `missing` | 古い 404 | 後に送った読み出しが先に反映された | `prepareGone` が `null` | 書かずに捨てる（`dropped`） | 写しに残った新しい値 | — |
| `Sync.deny` | `projects.list` を読み切れない | 回線 | `refresh` が `null` | 保留を続ける | 読み直しを待つ表示 | 次の回で読み直す |
| `createReaders` | 読み出しが 5xx・通信の失敗 | 回線 | `classifyRead` と同じ分け方 | 呼び出し元へ返す（`temporary`） | 段の今の扱いのまま | 次の回 |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| `apply` と、そろえ方の回（`nd-sync`） | 写し・見える対象の記録 | 書き込みは今の `commitGuarded` で持ち主と番号を照らす。表示の判定は `nd-authz` の共有ロック | 番号の新しい方だけが残る |
| `deny`・`missing` と失効の反映・段 1 の定期の確かめ | 保留の並び | `holdDenied` の排他ロック（今のまま）。`holdDenied` が `stale` を返したら、`deny` と `missing` が同じセッションで書き込みをやり直す | 同じプロジェクトを 2 度足しても結果は同じ。保存を確かめてから `projects.list` を読み直す |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `Sync.begin`・`Sync.apply` | `reload`・`replace`・`missing`（`sync.ts`）・`judgeVisibility`・`withAuthzLock`（`authz.ts`） | `apps/web/src/offline/sync.ts` と `authz.ts` を読む | 使う。`reload` の中身を `applyRead(owner, read, fetchSeq)` に切り出し、`reload` と `apply` の両方が呼ぶ |
| `Sync.deny` | `holdDenied`（`revocation.ts`）・`refresh` | 同上 | 使う |
| `createReaders` | `routeClientOf`・`classifyRead` | この文書の「ルートごとのクライアント」と「読み出し」 | 使う |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `Sync.apply` | 判定を通ると `show` を 1 回呼ぶ（`sync.test.ts`） | 判定の後に排他ロックで失効を書いても、表示に出ない | 番号が失効より古いと `dropped`。`prepareReplace` が `null` の古い応答と、より新しい削除の印のある対象で `show` を呼ばない。セッションが違うと何も書かない |
| `Sync.deny` | 保留の並びに足し、`projects.list` を全ページ読み、返らなければ写しを消す | 段 1 の書き込みと競合して `holdDenied` が `stale` を返すと、やり直して保存してから読み直す | 読み切れなければ保留を続ける。やり直しの上限で、メモリの保留と合図に切り替わり、別のタブも保留する。`stale` のまま読み直しへ進まない。セッションを切り替えた後に `session` を返し、切り替え先の画面を保留しない |
| `missing` | 今の 404 で、削除の印と保留を保存してから `projects.list` を読み直す | 段 1 と競合すると、削除の印から作り直して保存してから読み直す。作り直しで古い 404 と分かれば捨てる | 古い 404 で何も書かない。保存の競合のまま `refresh` を始めない。`refresh` も失敗したとき、別のタブにそのプロジェクトの資料が残らない |
| `applyRevocation` | 割り当てを外されたプロジェクトがあると、記録と `nd-authz-gen` の両方の世代を進める（`revocation.test.ts`） | 許す集合と保留の並びが同じ定期の確かめ（`refresh`）では世代を進めず、別のタブの資料が隠れない | — |
| `holdDenied` | `committed` で `held` を返し、新しく足したプロジェクトがあれば失効の世代を進める | 拒否の保存と同じセッションの token の取り直し（`writeRefreshed`）が重なり、ログインの行の IV だけが変わった `stale` で `stale` を返し、`deny` がやり直して保留を保存する | セッションの替わった `stale`（利用者か指紋が違う）で `session`、同じ利用者と指紋の `stale` で `stale` を返す |

## 書き込み

満たす決定: 決定 4、受け入れ条件 12〜16・19・20、Value 9

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createWriter` | `apps/web/src/screens/shared/write.ts` | 新設 | `<R extends RouteId>(client: RouteClient<R>, io: ScreenIo) => Writer<R>` | 入力の検査を通った値から共通の組み立てでアイテムを組み、操作の区分に従って送る列・確定待ち・直の送信へ分ける |
| `Writer.submit` | 同上 | 新設 | `(op: RouteOperationName<R>, values: unknown, ctx: { ids: Record<string, string>; check?: Record<string, string \| number> }) => Promise<WriteOutcome>` | 確定を押した時点の値でアイテムを組み、送るか置く |
| `Writer.recheck` | 同上 | 新設 | `(pending: UnconfirmedWrite) => Promise<WriteOutcome>` | 「確かめ直す」。対象を読み直す。`pending.resend` が `with_body`（元の本文と冪等キーを持つ件）で期限の内なら、同じキーで 1 回だけ送り直す。`state_only`（秘密を残さない件・冪等キーを持たない件・端末のデータを使えずに本文を残さない件）は送り直さず、`judgeReread` の結果と今の状態を返す。判断できなければ、画面で確かめる場所（`model_keys.create` なら R11 のキーの一覧、`projects.close` なら R8 のプロジェクトの状態）を `WriteOutcome.unconfirmed` の `checkAt` で返す |
| `classifyDirect` | 同上 | 新設 | `(reply: Exclude<ApiReply, { kind: "aborted" }>, resent: boolean) => DirectVerdict` | 直の送信の応答を、確定した・確定していない・確定したか分からない・認証に分ける |
| `deniedProjectOf` | 同上 | 新設 | `(op: OperationDef, item: Record<string, unknown>, verdict: DirectVerdict, routeProjectId: string \| null) => string \| null` | 権限の喪失を示し得る 403・404 のとき、失効の処理へ渡すプロジェクトの ID を返す |
| `judgeReread` | 同上 | 新設 | `(op: string, sent: Record<string, unknown>, lastReply: DirectVerdict, after: unknown) => RereadRow` | 送り直しを止めた後に読み直した結果が、確定した・確定していない・処理中・判断できないのどれかを返す |
| `isUnappliedEnd` | 同上 | 新設 | `(lastReply: DirectVerdict \| null) => boolean` | 同じキーの送り直しの応答が「未適用の終了」（アイテムの 409 で、理由が `in_progress` でない）なら真を返す。`judgeReread` と画面の確定のボタンの判定は、これだけを使う |
| `Writer.startAnew` | 同上 | 新設 | `(pending: UnconfirmedWrite) => Promise<WriteOutcome>` | 「別のスプリントとして始める」など、利用者が別の操作として選んだときだけ、確認のダイアログの後に新しいキーで組み直して送る。残った件は保留の件の一覧に残す |
| `createUnconfirmedStore` | 同上 | 新設 | `(d: { device: ScreenDevice \| null; blind: Pick<Storage, "getItem" \| "setItem">; locks: LockManager; owner: SessionOwner; userId: string; wallNow: () => number }) => UnconfirmedStore` | 直に送る書き込みの「送信中」の記録を、初回の送信の前に登録する（`claim`）。どちらの経路でも、最初に利用者の ID・操作・対象の ID の SHA-256 を名前にした Web Locks の排他ロックを `ifAvailable` で取り、取れなければ `busy` を返す。取れたら、そのタブに記録がある間は持ち続ける。端末のデータがあれば、そのロックの中で #12 の保留の件（暗号化）に本文ごと置き、同じ利用者・操作・対象の記録の確認と登録を 1 つのトランザクションで行い、既にあればその件を返す。無ければ記録をメモリにだけ持ち、`blind`（`localStorage`）の `nd-direct-blind` に乱数と保持期間の終わりの時刻だけの印を足す。`sessionStorage` は使わない。ほかのタブとの間に中身を流さない |
| `UnconfirmedStore.release` | 同上 | 新設 | `(claim: Claim) => Promise<void>` | 送信の口が送信の直前の照合で `aborted` を返したとき（fetch を呼んでいない）に呼ぶ。その押下が作った記録だけを消し（端末のデータがあれば保留の件を、無ければメモリの記録と自分の印を）、その押下が取った排他ロックを放す |
| `UnconfirmedStore.blinded` | 同上 | 新設 | `() => boolean` | `nd-direct-blind` に保持期間の内の印が 1 つでもあるか、このタブが端末のデータを使えないときに真を返す。真の間、画面は照合の値（`version`）を持たない冪等キーつきの操作の通常の確定を出さず、確認のダイアログを通してから `Writer.startAnew` で送る。保持期間を過ぎた印は消す |
| `resendWaitMs` | 同上 | 新設 | `(attempt: number, reply: ApiReply, wallNow: number) => number` | 送り直しの前の待ち時間を返す。429 は `retryUntilFrom` に任せる |
| `buildItem` | `apps/web/src/offline/item-build.ts` | 新設 | `(input: BuildInput, d: { clock: Clock; ops?: readonly OperationDef[] }) => BuildResult` | ルートの ID・照合の値・入力欄の値からアイテムを組み、完全なアイテムの形で検査し、冪等キーと `localId` を作る |
| `rebuildLegacy` | 同上 | 新設 | `(item: OutboxItem, d: { ops?: readonly OperationDef[] }) => { ok: true; item: Record<string, unknown> } \| { ok: false }` | `item` を持たない旧形式のまだ送っていない件を、保存した入力と照合の値から組み直す |
| `Outbox.enqueue` | `apps/web/src/offline/outbox.ts` | 変更 | `(owner: Owner, draft: Draft, also?: (tx: GuardedTx) => Promise<boolean>) => Promise<OutboxItem>` | `Draft` の `item`・`localId`・`idempotencyKey` をそのまま持ち、新しいキーも識別子も作らない |
| `outboxRowOf` | 同上 | 変更 | `(keys, body: OutboxBody, kind) => Promise<OutboxRow>` | `answerTag` を `localIdOf(body)` から作る |
| `localIdOf` | 同上 | 新設 | `(body: OutboxBody) => string` | 新しい形式は `localId`、旧形式は今までのキーを返す |
| `bodyOf` | `apps/web/src/offline/send.ts` | 変更 | `(item: OutboxItem) => { kind: "send"; item: Record<string, unknown> } \| { kind: "hold" }` | `item` を持つ件はそのまま、旧形式は `rebuildLegacy` で組み直し、組めないか送り始めた件は保留にする |
| `QueueSender.withdraw` | 同上 | 変更 | `(owner, answerTag, conversation?, reason?: string) => Promise<"removed" \| "held" \| "enqueued" \| "unconfirmed">`。`reason` を足す | 送信中の件では、取り下げの求めと理由を元の件に保存し、投稿の成功の後に、保存した理由を入力欄の値に入れて取り下げの件を `buildItem` で組んで検査する。外れたら元の件を保留にする |

- `Writer.submit`
  - 事前条件: `values` は `checkFields` を通った値である。`ctx.check` は確定を押した時点に画面が表示していた読み出しの結果から取る
  - 事後条件: 送る列と確定待ちの件は、確定のときに検査したアイテムとキーをそのまま持つ。同じ押下でキーを 2 度作らない
  - 副作用: ネットワーク（直の送信と時刻の読み出し）。端末のデータを使えるときは IndexedDB の送る列。失効の処理へ渡すときは `deny` かメモリの保留
- `buildItem`
  - 事後条件: `idempotencyKey` は操作の定義の `idempotencyKey` が真のときだけ値を持ち、アイテムの `idempotency_key` と同じである。`localId` はどの操作にも作る

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `Writer.submit` | 組んだアイテムが完全な形に外れる | 画面の誤り | `buildItem` の `ok: false` | 止める | 共通のエラー（項目の文言は出さない） | 画面を直す |
| `Writer.submit` | 確定していない（400・403・404・409・422・429） | サーバーの拒否 | `classifyDirect` | 呼び出し元へ返す | 理由の文言。入力欄の値を残す。429 は待ちの後に押し直せること | 押し直せる |
| `Writer.submit` | 権限の喪失を示し得る 403・404 | 割り当ての外れ | `deniedProjectOf` | 失効の処理へ渡す（`deny` かメモリの保留） | 理由の文言と、そのプロジェクトの画面の保留 | 読み直しで解けるか消える |
| `Writer.submit` | 確定したか分からない・冪等キーあり | 409 `in_progress`・5xx・通信の失敗・HTTP 200 の `response_invalid` | `classifyDirect` | 再試行（同じアイテムとキー） | 「確定を確かめています」。確定のボタンを押せない | 上限と期限まで |
| `Writer.submit` | 確定したか分からない・冪等キー無し | 同上 | 同上 | 対象を読み直す | 今の状態と押し直しの案内 | 押し直せる |
| `Writer.submit` | 送り直しの拒否・期限切れ・上限 | 今の認可・24 時間の保持 | `classifyDirect`（`resent`）・`checkDeadline`・回数 | 対象を読み直し `judgeReread` へ | 「確定したかを確かめられませんでした」。ボタンは `judgeReread` の行どおり | 「確かめ直す」で同じキーを 1 回 |
| `Writer.submit` | 送っていない（`aborted`） | 照合が外れた | 応答の `kind` | 何もしない | 今のセッションの状態に従う | 送り直さない |
| `Writer.submit` | 照合の値がそろわない確定待ち | 読み出しの結果を持っていない | `MissingCheckError` | 止める | 共通のエラー | 画面を直す |
| `rebuildLegacy` | 組み直せない | 保存した入力の形が新しい形と合わない | 完全なアイテムの形の検査 | 呼び出し元へ返す（`ok: false`） | 入力を残した保留の件 | 利用者が保留の件の一覧で押し直す |
| `bodyOf` | 送り始めた旧形式の件 | 元の本文を作れない | `sendStarted` | 保留にする（結果の分からない件） | 同上 | 同上 |
| `QueueSender.withdraw` | 取り下げのアイテムが形に外れる | 項目の ID・会話の ID が無い | `buildItem` | 元の件を保留にする | 保留の件の一覧に出る | 同上 |

### 処理の手順

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `Writer.submit` | キャッシュして送る・端末のデータあり | `press` で送る列へ置き、`queued` |
| `Writer.submit` | 確定待ち・つながっていない・端末のデータあり | `press` で確定待ちへ置き、`pending` |
| `Writer.submit` | 確定待ちかキャッシュして送る・端末のデータ無し・つながっていない | `offline`（「つながると使えます」） |
| `Writer.submit` | つながってから押す・つながっていない | `offline` |
| `Writer.submit` | 上のどれでもない・冪等キーを持つ操作 | 直に送る。初回の前に `io.readTime()` で API の時刻を読み、送り直しの起点に使う |
| `Writer.submit` | 上のどれでもない・冪等キーを持たない操作 | 時刻を読まずに、すぐ直に送る（送り直さないので起点が要らない） |
| `Writer.submit` | 直に送る前 | 初回の送信の前に `createUnconfirmedStore.claim` で「送信中」の記録を登録する。同じ利用者・操作・対象の記録の確認と登録は同じ排他区間で行う |
| `Writer.submit` | `claim` が `busy` を返した（別のタブが同じ排他ロックを持つ） | 送らずに「別のタブで同じ操作の結果を確かめています」を返す |
| `Writer.submit` | `claim` の後、送信の口が `aborted` を返した | `UnconfirmedStore.release` でその押下の記録を消し、ロックを放してから、`aborted` を返す。記録を「送信中」のまま残さない |
| `Writer.submit` | `UnconfirmedStore.blinded()` が真で、照合の値を持たない冪等キーつきの操作 | 通常の確定では送らない。画面は確認のダイアログを出し、利用者が確かめた後に `Writer.startAnew` で送る |
| `Writer.submit` | 同じ操作と同じ対象に、結果の分からない件か送信中の件が残っている（`claim` が既にある件を返した） | 新しく組まず、残った件の「確かめ直す」を主の操作にする（`Writer.recheck`）。新しいキーで送るのは `Writer.startAnew` だけ |
| `classifyDirect` | 初回・アイテムの成功 | 確定した |
| `classifyDirect` | 初回・アイテムの 400・403・404・409（`in_progress` を除く）・422、要求全体の 429 | 確定していない |
| `classifyDirect` | 初回か送り直し・`in_progress`・5xx・`network` | 確定したか分からない |
| `classifyDirect` | 初回か送り直し・HTTP 200 で検証を通った成功のアイテムが無い（`response_invalid`） | 確定したか分からない（冪等キーを持つ操作は同じキーで送り直し、持たない操作は対象を読み直す） |
| `classifyDirect` | 送り直し・アイテムの 400・403・404・409・422 | 確定したか分からない（送り直しをやめて読み直す） |
| `classifyDirect` | 送り直し・要求全体の 429 | 確定したか分からない（`Retry-After` まで待って送り直す） |
| `classifyDirect` | 401 | 認証（`handleAuthReply`） |
| `deniedProjectOf` | プロジェクトに属する操作・アイテムの 404 | プロジェクトの ID |
| `deniedProjectOf` | プロジェクトに属する操作・アイテムの 403・`keepsAccessReason` が偽 | プロジェクトの ID |
| `deniedProjectOf` | 上のどれでもない | `null` |

送り直しを止めた後の `judgeReread` の行は、操作ごとに次のとおりである。表に無い操作は「判断できない」にする（設計文書の「送り直しの続け方」）。`judgeReread` は「確定した」を返さない。確定したと決めるのは、同じキーの送り直しのアイテムの成功だけで、`Writer` が `classifyDirect` の結果で決める。対象の状態は、別の人の答えや、同じ語でも外す課題の指定が違う答えでも同じに見えるためである。

「確定していない」を返すのは、直前の同じキーの応答（`lastReply`）が「未適用の終了」（設計文書の「送り直しの続け方」）のときだけである。未適用の終了とは、同じキーの送り直しに返ったアイテムの 409 のうち、理由が `in_progress` でないものである。判定は `isUnappliedEnd(lastReply)` の 1 か所に置き、下の表の各行はこの関数だけを参照する。`lastReply` がそれ以外（409 `in_progress`・400 `item_invalid`・422 `idempotency_key_reused`・要求全体の 429・5xx・通信の失敗・応答を失った（`null`）・アイテムの 403・404）なら、先の要求がまだ処理中かもしれないので、対象が操作の前のままでも「処理中か分からない」（`in_progress`）を返す。

| 操作 | 読み直す対象 | 状態が変わった（`changed`。今の状態を出し、送った操作の結果は分からないとする。確定のボタンは押せない） | 確定していない（`not_confirmed`） | 処理中か分からない（`in_progress`） |
| --- | --- | --- | --- | --- |
| `approvals.answer` | `approvals.get` | 答え済み（答えた人と答えの語・外した課題を今の状態として出す） | 待っていて、`version` が送った値と同じで、`isUnappliedEnd(lastReply)` が真 | 待っていて、`version` が送った値と同じで、`isUnappliedEnd(lastReply)` が偽 |
| `questions.answer` | `questions.get` | 答え済み（答えた人と答えを今の状態として出す） | 同上 | 同上 |
| `sprints.cancel` | `sprints.get` | 取り消し済み・取り消しの途中 | 動いていて、`version` が送った値と同じで、`isUnappliedEnd(lastReply)` が真 | 動いていて、`version` が送った値と同じで、`isUnappliedEnd(lastReply)` が偽 |
| `sprints.create` | 読み直さない（R4 は `sprints.list` を呼べず、同じ課題を含むスプリントを今回の送信に結び付けられない） | — | — | —（`judgeReread` はいつも「判断できない」を返す） |
| `project_transfers.create` | `projects.get` | 移行がある（移す先を今の状態として出す） | 移行が無く、`version` が送った値と同じで、`isUnappliedEnd(lastReply)` が真 | 移行が無く、`version` が送った値と同じで、`isUnappliedEnd(lastReply)` が偽 |
| `invitations.accept` | 枠の `teams.list`（本人の所属だけを返し、チームの中身を読まない）。`seats.list` は読まない | 対象のチームの行がある（加わっている。`invitation` を外した R9 を開く） | — | — |

招待のリンクの経路（「R9 の招待のリンク」）では、同じキーの送り直しの結果を先に使う。成功なら加わったとして R9 を開く。結果が分からないときだけ、上の表のとおり `teams.list` で加わっているかを確かめる。

- 繰り返しの終わる条件: 送り直しは `RESEND_LIMIT` 回まで。期限（`checkDeadline` が `send` 以外）か、`classifyDirect` が送り直しをやめる行を返したら止める
- 計算量の注意: 待ちは `setTimeout` で、画面を離れたら `AbortSignal` で止める。止めた後に応答が届いても反映しない。止めた件は `createUnconfirmedStore` に残し、捨てない
- R4 のスプリントの開始: 送り直しを止めたら「確定したかを確かめられませんでした」・「確かめ直す」（同じキー）・R3 へのリンクを出し、開始のボタンは押せないままにする。別に「別のスプリントとして始める」を出し、押すと「先の開始が済んでいれば、スプリントが 2 つになります」の確認のダイアログの後に `Writer.startAnew` を呼ぶ。R4 を再読み込みするか別のタブで開くと、`createUnconfirmedStore` が同じプロジェクトの開始の件を返し、同じ出し方から始める
- 1 度だけ返す値を持つ操作（`delegations.create`・`machines.create`）: 送り直しのアイテムが成功し、`onceOnly` の項目が `null` なら、`WriteOutcome` を `confirmed` の `tokenLost: true` にする。R14 と R11 は、設計文書の「処理の流れ」のとおり、token を表示できないことと、取り消し（`delegations.revoke`）か外し（`machines.delete`）の後に発行し直す案内を出し、取り消すか外すまで発行し直しのボタンを出さない

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `RESEND_LIMIT` | 定数 | `write.ts` | 5 |
| `RESEND_BASE_MS` | 定数 | `write.ts` | 1,000（送り直すたびに倍にし、16,000 で止める） |
| `WriteOutcome` | 型（`confirmed`（`item`: `createOperationClient` が検証した成功のアイテム。`tokenLost?: true`）・`rejected`（理由）・`unconfirmed`（`RereadRow`・読み直した対象の今の状態 `state`・`UnconfirmedWrite`・確かめる場所 `checkAt?: RouteId`）・`checking`・`queued`・`pending`・`offline`・`aborted`）。R4 は `confirmed.item` のスプリントの ID で R5 を開き、R14 と R11 は `tokenLost` のとき `confirmed.item` の委任の ID か手元のマシンの ID を取り消す対象にする | `write.ts` | — |
| `UnconfirmedWrite` | 型（`{ operation; userId; target: string; item: Record<string, unknown> \| null; idempotencyKey: string \| null; resend: "with_body" \| "state_only"; phase: "sending" \| "stopped"; sentAt; sentPerf; lastReply: DirectVerdict \| null }`。`target` は操作の名前とルートの ID から作る。`resend` は、`item` と `idempotencyKey` の両方を持つときだけ `with_body` にする。秘密の項目を持つアイテムは `item` を `null` にする。端末のデータを使えないときはメモリにだけ持つ） | `write.ts` | — |
| `DENY_RETRY` | 定数 | `sync.ts` | 3 |
| `RereadRow` | 型（`"changed" \| "not_confirmed" \| "in_progress" \| "unknown"`。`confirmed` は持たない。確定は同じキーの送り直しの成功で `WriteOutcome.confirmed` になる） | `write.ts` | — |
| `BuildInput` | 型（`{ operation: string; fields: unknown; ids: Record<string, string>; check?: Record<string, string \| number> }`） | `item-build.ts` | — |
| `BuildResult` | 型（`{ ok: true; item; idempotencyKey: string \| null; localId: string } \| { ok: false; issues: z.core.$ZodIssue[] }`） | `item-build.ts` | — |
| `Draft` | 型（今の項目に `item: Record<string, unknown>`・`localId: string`・`idempotencyKey: string \| null` を足す） | `outbox.ts` | — |
| `OutboxBody` | 型（`idempotencyKey: string \| null`・`localId?: string`・`item?: Record<string, unknown>`。旧形式の件は `localId` と `item` を持たない） | `outbox.ts` | — |

送り直しの期限の余裕（23 時間・2 分）は、今の `send.ts` から `resend-time.ts` へ移した定数を読む。既定の待ち時間は、`send-wait.ts` の `retryUntilFrom` を読む。`write.ts` には、どちらの値も写さない。

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 直の送り直しと、同じ画面の確定のボタン | 冪等キー | 送り直しが終わるまで確定のボタンを押せなくする | 同じキーで送るので、2 度目は 1 回目の結果を返す |
| 初回の送信・結果の分からない件と、再読み込み・別のタブの同じ操作 | 冪等キー・残った件 | 初回の送信の前に `claim` を呼ぶ。どちらの経路も、最初に利用者の ID・操作・対象の ID の SHA-256 を名前にした Web Locks を `ifAvailable` で取り、取れなければ `busy`。取れたら記録がある間は持ち続ける。端末のデータがあれば、その中で保留の件の排他ロックを取り、同じ利用者・操作・対象の記録の確認と「送信中」の記録の登録を 1 つのトランザクションで行う。無ければメモリに記録を持ち、`nd-direct-blind` に印を足す。画面は、既にある件を返されたら新しく組まずに残った件から始める | 新しいキーは `Writer.startAnew` でだけ作る。片方のタブだけが端末のデータベースを開けないときも、同じロックを先に取るので 2 つの `claim` は成功しない。片方の保存先にしか記録が無い場合は次のとおりである。端末のデータベースにだけある記録は、端末のデータを使えないタブからは読めないので、そのタブは `blinded()` が真になり通常の確定を出さない。メモリにだけある記録は、そのタブが生きている間はロックで、再読み込みか閉じた後は印で、ほかのタブの通常の確定を止める。記録がある間は `beforeunload` の確認も出す |
| `enqueue` と別のタブの `enqueue` | 送る列の番号 | 今の `nd-outbox` の錠 | `localId` が同じ件は 1 つだけになる |
| 送信中の取り下げと送る列の送信 | 件 | 今の `withSigninLock` | 今のまま |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `bodyOf` | 旧形式の件を組み直したか保留にしたか、操作の名前 | `info`（`log.info`） | 入力の値・アイテムの値・冪等キー |
| `QueueSender.withdraw` | 取り下げのアイテムを組めずに保留にしたこと、操作の名前 | `warn` | 項目の本文 |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `Writer.recheck` | `Writer.submit` の送り直し・`judgeReread` | この文書の「書き込み」 | 使う。読み直しと 1 回の送り直しを組むだけにする |
| `createWriter`・`Writer.submit` | react-hook-form | 設計文書の決定 4 と LIB4 | 使えない（決定 4） |
| `classifyDirect` | `classifyResult`（`send.ts`） | `apps/web/src/offline/send.ts` を読む | 使えない。初回の 403・404 を保留の件にする送る列の判定で、画面の 3 つの結果と分け方が違う。429 と 5xx の扱いは同じにそろえる |
| `deniedProjectOf` | `keepsAccessReason` | この文書の「操作の形」 | 使う |
| `judgeReread` | — | `grep -rn "reread\|judge" apps/web/src` | 該当なし。新しく作る |
| `resendWaitMs` | `retryUntilFrom`（`send-wait.ts`） | `grep -n "export" apps/web/src/offline/send-wait.ts` | 429 では使う。ほかは倍にする待ちを持つ |
| `buildItem` | `newIdempotencyKey`（`@nd-factory/core/ids`）・`itemWith` | `grep -n "newIdempotencyKey" -r apps/web/src` | 使う（キーと `localId` の両方） |
| `rebuildLegacy` | `bodyOf` の今の組み立て | `apps/web/src/offline/send.ts` を読む | 使えない。`id` を足し `strictObject` に拒まれる形を作る |
| `localIdOf` | — | `grep -n "answerTag" apps/web/src/offline/outbox.ts` | 該当なし。新しく作る |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `Writer.submit` | オフラインで承認を確定待ちに置き、つながった後に送ったアイテムが確定のときのアイテムとキーに一致する（`write.test.ts`） | 押した後に写しが新しくなっても送る値が変わらない | 端末のデータを使えないのに送る列へ置かない。`aborted` を送り直さない |
| `classifyDirect` | 初回の成功で確定した | 送り直しの 429 で待って送り直す | 送り直しの 403 で「確定しませんでした」と出さない。初回の 403 で確定していない。HTTP 200 の `response_invalid` で確定したか分からない |
| `deniedProjectOf` | 承認の 403 でプロジェクトの ID | — | `role_insufficient` と `monthly_cap_reached` で `null` |
| `judgeReread` | 表の 6 つの操作の各行。`lastReply` が `in_progress` でない 409 で対象が操作の前なら `not_confirmed` | 表に無い操作で判断できない。`sprints.create` はいつも判断できない | 読み直しに失敗したら判断できない。直前の応答が `in_progress`・400 `item_invalid`・422 `idempotency_key_reused`・429・通信の失敗・応答を失った・403・404 のどれかで依頼が待っていて同じ `version` なら処理中か分からないで、確定のボタンを押せない。答え済みの依頼を読むと `changed` を返し、確定とは扱わない。招待の確かめで `seats.list` を呼ばない |
| `Writer.submit`（直の送信） | キーを持たない操作は `readTime` を呼ばずに送る | — | 初回の成功の応答を失った委任の発行で、送り直しの成功の token が `null` なら `tokenLost` を返す |
| `createUnconfirmedStore` | R4 の開始の件が、再読み込みと別のタブで引ける（端末のデータあり）。初回の応答を待つ間に別のタブで `claim` すると、既にある件か `busy` が返り、新しく送らない | 一方のタブは端末のデータあり、もう一方は無しで、両方から R4 の開始を押すと、片方の `claim` だけが成功する。端末のデータが無いタブを再読み込みした後、別のタブの `blinded()` が真になり、通常の開始を出さない。印は保持期間を過ぎると無視される。送信の直前の照合で `aborted` になると、`release` で記録が消えてロックが放され、サインインし直した同じ利用者が通常の開始を押せる | 秘密の項目を持つアイテムを残さない。端末のデータが無いとき、`sessionStorage` と `localStorage` に対象の ID・冪等キー・本文（会話の本文・答え・理由）を置かない（両方の中身を見る）。印は乱数と時刻だけを持つ。タブの間に中身を流さない。新しいキーでの開始は `startAnew` を通したときだけ |
| `resendWaitMs` | 1・2・4・8・16 秒 | 5 回目で 16 秒 | `Retry-After` が無い 429 で既定の待ち時間 |
| `buildItem` | 冪等キーを持つ操作にだけ `idempotency_key` が 1 つ入る（`apps/web/test/offline/item-build.test.ts`） | キーを持たない操作にも `localId` がある | 形に外れると `ok: false` |
| `rebuildLegacy` | まだ送っていない旧形式の件を新しい形式で組む | — | 組めない件で `ok: false` |
| `Outbox.enqueue` | `Draft` のキーと `localId` をそのまま持つ（`outbox.test.ts`） | — | 照合の値がそろわないと `MissingCheckError` |
| `bodyOf`・`QueueSender.withdraw` | `item` を持つ件をそのまま送る。取り下げの件が `item` を持つ（`send.test.ts`） | — | 送った後の旧形式の件を組み直さずに保留にする |

## 送り直しの期限

満たす決定: 決定 4、受け入れ条件 12・20、設計文書の「送り直しの続け方」

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `readApiTime` | `apps/web/src/offline/resend-time.ts` | 新設 | `(send: ApiSender, d: { round?: SessionOwner; perfNow: () => number; wallNow: () => number }) => Promise<{ reply: ApiReply; apiNow: number \| null; since: { perf: number; wall: number } }>` | 送り直しの直前に `projects.list` の最初のページを読み、応答の `Date` から API の時刻を得る |
| `checkDeadline` | 同上 | 変更（`send.ts` から移す） | `(t: DeadlineInput, apiNowMs: number \| null, wallNowMs: number, perfNowMs?: number) => "send" \| "expired" \| "unknown"` | 冪等キーの保持期間を API の時刻と端末の経過の両方で確かめる |
| `dateOf` | 同上 | 変更（`send.ts` から移す） | `(header: string \| null) => number \| null` | `Date` の見出しを時刻に直す |
| `readTime` | `apps/web/src/offline/send.ts` | 変更 | 今のまま（`(round: Round) => Promise<TimeRead \| null>`） | `readApiTime` を呼び、401・429・時刻の保存の副作用だけを今のとおり持つ |

- `readApiTime`
  - 副作用: ネットワーク（`projects.list` を 1 回）

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `readApiTime` | `Date` が無いか読めない | 中継・CORS | `dateOf` が `null` | 呼び出し元へ返す（`apiNow: null`） | 呼び手の `checkDeadline` が `unknown` を返す | 送り直さない |
| `readApiTime` | 読み出しの失敗 | 回線・401・429 | 応答の `kind` とHTTP のステータスコード | 呼び出し元へ返す | 呼び手が扱う | 呼び手が判断する |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `DeadlineInput` | 型（`{ kind: "queued" \| "confirm" \| "direct"; pressedAt: number; pressedFloor: number \| null; sendStarted: boolean; sentAt: number \| null; sentPerf?: number }`。`OutboxItem` はこの型を満たす） | `resend-time.ts` | — |
| `API_DEADLINE_MS`・`KEY_RESEND_MS` | 定数 | `resend-time.ts`（`send.ts` から移す） | 今の値（24 時間から 2 分を引いた値・23 時間） |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `readApiTime` | `readTime`（`send.ts`） | `apps/web/src/offline/send.ts` を読む | 読み出しの部分を移して使う。401・429・時刻の保存は送る列の回の副作用なので `send.ts` に残す |

`direct` では、`sentPerf` から `perfNowMs` までの経過と、`sentAt` から端末の時計までの経過の両方を見る。どちらかが `KEY_RESEND_MS` を超えたら `unknown` にする。

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `checkDeadline` | 送る列の今のテストがそのまま通る（`apps/web/test/offline/resend-time.test.ts`・`send.test.ts`） | API の時刻で 23 時間ちょうど。端末の時計と `performance.now()` を進めたスリープの後 | 初回の時刻か API の時刻が読めないと `unknown` |
| `readApiTime` | `Date` から時刻を得る | — | `Date` が無いと `null`。応答を失った後は前の `Date` を使わない |

## 入力の検査

満たす決定: 決定 4、受け入れ条件 19

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `checkFields` | `apps/web/src/screens/shared/form.ts` | 新設 | `(operation: string, values: unknown) => { ok: true; value: unknown } \| { ok: false; errors: Readonly<Record<string, MessageKey>> } \| { ok: false; screenError: true }` | 操作の `fields` で検査し、外れた入力欄ごとに `fields.<操作>.<項目>.<外れ方>` のキーを返す |
| `failureKindOf` | 同上 | 新設 | `(issue: z.core.$ZodIssue) => "required" \| "tooLong" \| "tooShort" \| "tooMany" \| "tooFew" \| "invalid"` | zod の issue の種類を外れ方へ当てる |
| `focusFirstError` | 同上 | 新設 | `(form: HTMLFormElement, errors: Readonly<Record<string, MessageKey>>) => void` | 外れた最初の入力欄へフォーカスを移す。文言は入力欄の `aria-describedby` で読ませる |

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `checkFields` | issue の `path` が入力欄に当たらない | 画面の誤り | `path[0]` が `fields` の鍵に無い | 呼び出し元へ返す（`screenError`） | 共通のエラー | 画面を直す |
| `checkFields` | 操作が `fields` を持たない | 画面の誤り | `operationByName(op).fields === null` | 止める（`TypeError`） | 単体テストで落ちる | 画面を直す |

### 内部のデータと定数

外れ方の当て方は次のとおりである。キーの形は設計文書の「文言のキー」の表にある。

| zod の issue | 外れ方 |
| --- | --- |
| `invalid_type` で入力が `undefined` か空文字 | `required` |
| `too_big`（`origin: "string"`）・`too_small`（`origin: "string"`） | `tooLong`・`tooShort`（`minimum` が 1 の空は `required`） |
| `too_big`（`origin: "array"`）・`too_small`（`origin: "array"`） | `tooMany`・`tooFew` |
| そのほか（`invalid_format`・`invalid_value`・判別の外れなど） | `invalid` |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `checkFields` | `@hookform/resolvers` の zod の resolver | 設計文書の決定 4 | 使えない（決定 4） |
| `failureKindOf` | zod の `flattenError` | zod 4 の API を読む | 使えない。外れ方の種類を返さない |
| `focusFirstError` | `ui/text-field.tsx` のエラーの表示 | `apps/web/src/ui/text-field.tsx` を読む | 文言の表示は使う。フォーカスの移しは無いので作る |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `checkFields` | `fields` を持つ操作ごとに、上限を 1 つ超える値と空の必須の欄で、その項目のキーを返す（`form.test.ts`） | 上限ちょうどは通る | 判別つきの union（差し戻しの理由）で例外にならず理由欄のキーを返す。当たらない `path` で `screenError` |
| `failureKindOf` | 表の各行 | `minimum: 1` の空文字で `required` | 知らない issue で `invalid` |

## 機能の画面

満たす決定: 決定 2・5・7、受け入れ条件 1〜18・21・27

### 関数の仕様

画面の部品は、どれも `RouteScreenProps<R>` を受け、`useScreenRead` と `createWriter` だけで読み書きする。`RouteScreenProps<R>` の形は `{ client: RouteClient<R>; io: ScreenIo; role: "owner" | "member" | "unknown"; frame: FrameState }` である。ダイアログは呼ぶ画面のファイルの中に置く。

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `SigninScreen` | `apps/web/src/screens/signin.tsx` | 変更 | 今のまま（`{ offline; onSignin }`） | `scenario` の値によらず通常のサインインの画面を出す（`empty`・`notFound` でも同じ） |
| `MeScreen` | `apps/web/src/screens/me.tsx` | 変更 | `(p: RouteScreenProps<"R14"> & { self: SelfSource; unlinkCurrent?: UnlinkCurrent; linkLogin?: LinkLogin }) => ReactNode` | R14 の項目・通知先・委任・サインインの手段を読み書きする。サインインの手段をつなぐ流れは `linkLogin` へ、今のログインの外しは `unlinkCurrent` へ渡し、どちらも `createWriter` を通さない |
| `OrganizersScreen` | `apps/web/src/screens/organizers.tsx` | 新設 | `(p: RouteScreenProps<"R2">) => ReactNode` | 一覧（止まったものが上・終わったものは畳む）と、狭い幅での会話への切り替え |
| `OrganizerChatScreen` | `apps/web/src/screens/organizer-chat.tsx` | 新設 | `(p: RouteScreenProps<"R15">) => ReactNode` | 会話の見出し・流れ・入力欄（立てた人だけ）・取り下げ |
| `ApprovalsScreen` | `apps/web/src/screens/approvals.tsx` | 新設 | `(p: RouteScreenProps<"R16">) => ReactNode` | 3 つの節・読めなかったプロジェクトの数・既読 |
| `ApprovalDetailScreen` | `apps/web/src/screens/approval-detail.tsx` | 新設 | `(p: RouteScreenProps<"R6">) => ReactNode` | 承認資料と答え。起票の依頼は 2 つの答えだけ |
| `QuestionScreen` | `apps/web/src/screens/question.tsx` | 新設 | `(p: RouteScreenProps<"R7">) => ReactNode` | 選択肢と「推し」、添える文。前もって選ばない |
| `SprintsScreen` | `apps/web/src/screens/sprints.tsx` | 新設 | `(p: RouteScreenProps<"R3">) => ReactNode` | スプリントの行と「始める」へのリンク |
| `SprintStartScreen` | `apps/web/src/screens/sprint-start.tsx` | 新設 | `(p: RouteScreenProps<"R4">) => ReactNode` | 課題の選択（20 件まで）・レーンの計画・使える量・始める |
| `SprintDetailScreen` | `apps/web/src/screens/sprint-detail.tsx` | 新設 | `(p: RouteScreenProps<"R5">) => ReactNode` | 見出し・人を待つもの・レーン・進捗の事象の 50 件の読み足し・取り消す |
| `ProjectSettingsScreen` | `apps/web/src/screens/project-settings.tsx` | 新設 | `(p: RouteScreenProps<"R8">) => ReactNode` | 名前・リポジトリ・割り当て。メンバーには読むだけ |
| `TeamScreen` | `apps/web/src/screens/team.tsx` | 新設 | `(p: RouteScreenProps<"R9">) => ReactNode` | 席・招待・プロジェクト・受け入れ待ち。チームを作る・人を招くのダイアログ。招待のリンクから開いたときは、招待を受ける操作だけを出す（下の「R9 の招待のリンク」） |
| `ProjectNewScreen` | `apps/web/src/screens/project-new.tsx` | 新設 | `(p: RouteScreenProps<"R10">) => ReactNode` | GitHub App の導入とリポジトリの選択。メンバーには案内の文 |
| `ExecutionScreen` | `apps/web/src/screens/execution.tsx` | 新設 | `(p: RouteScreenProps<"R11">) => ReactNode` | 実行の場所・推論の手段・キー・手元のマシン（登録のダイアログ） |
| `UsageScreen` | `apps/web/src/screens/usage.tsx` | 新設 | `(p: RouteScreenProps<"R12">) => ReactNode` | 使える量と費用、上限額の確認のダイアログ |
| `AuditScreen` | `apps/web/src/screens/audit.tsx` | 新設 | `(p: RouteScreenProps<"R13">) => ReactNode` | 記録の一覧と絞り込み（メンバーには主体の絞り込みを出さない） |

- 各画面
  - 事後条件: メンバーに許されない操作は、`role` が `owner` のときだけ描く（`unknown` では描かない）。読み書きは `useScreenRead` と `createWriter` を通したものだけである。例外は、R14 のつなぐ流れと今のログインの外し（入口へ渡す）である
- R9 の招待のリンク
  - 招かれた人はまだ席を持たないので、`teams.list` に対象のチームの行が無く、`roleFor` は `unknown` を返す。そのため、一般のレイアウトと役割の判定に乗せると、招待を受ける操作にたどり着けない。screens.md の R9 の行（「招かれた人が招待のリンクから開いたときは、招待を受ける（`invitations.accept`）だけを出す」）に沿って、別の経路にする
  - 招待のリンクは、R9 のパスにクエリパラメータ `invitation`（招待の ID）を付けた形とする。この形は、招待のメールを送る #4 の受け入れ条件に足して合わせる（設計が承認された後に #4 の持ち主へ頼む）
  - `TeamScreen` は、`invitation` があれば `InvitationAccept` の部品だけを描く。`teams.get`・`seats.list`・`invitations.list`・`projects.list`・`project_transfers.list` は読まず、`role` も見ず、チームの名前・席・管理の操作を出さない。出すのは「招待を受ける」（`invitations.accept`。`human_only`・つながってから押す）だけである
  - 受けて成功したら、枠の `teams.list` を読み直し、`invitation` を外した R9 を開く。そこからは一般のレイアウトと役割の判定に乗る
  - サインインしていなければ、R1 へ移り、サインインの後に招待のリンクへ戻る（今の戻り先の扱い）

### 異常系の処理

画面ごとの失敗の見せ方は、設計文書の「オンラインの空と見つからないの出し方」と screens.md の画面ごとの項目のとおりで、どの画面も `ReadState` と `WriteOutcome` の値で出し分ける。表の分類は、この設計の実装では変えない。画面に固有のものだけを挙げる。

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `SprintStartScreen` | 409 `credential_rotation_in_progress`・403 `monthly_cap_reached` | 差し替え中・上限 | `WriteOutcome.rejected` | 呼び出し元へ返す | 理由の文言（R12 へのリンク）。保留しない | 押し直せる |
| `ProjectSettingsScreen` | 409 `project_transfer_in_progress`・`credential_rotation_in_progress` | 移行中・差し替え中 | 同上 | 同上 | 理由の文言 | 同上 |
| `ApprovalDetailScreen` | 409 `version_mismatch` | 資料が変わった | 同上 | 読み直す | 「承認資料が変わりました」と新しい資料 | もう一度押す |
| `MeScreen` | 今のログインの外しの入口が無い・使えない | #4 の手順が無い・端末のデータを使えない・オフライン | `unlinkCurrent` の有無と戻り値 | 既定値で続ける | その行の「外す」を出さないか、「つながると使えます」で押せない | — |
| `MeScreen` | つなぐ流れの入口が無い・使えない | #4 の手順が無い・端末のデータを使えない・オフライン | `linkLogin` の有無と `start` の戻り値 | 既定値で続ける | 「つなぐ」を出さないか、「つながると使えます」で押せない | — |
| `MeScreen` | 戻った後に画面を読み込み直した | 利用者の再読み込み | `linkLogin.resume()` の段 | 段が `confirming` なら入口が同じキーで確定を送り直し、`confirm_ready` か `exchanging` なら入口が交換を送り直して確認のダイアログを出し直す | 確認のダイアログか結果 | 入口が判断する |
| `TeamScreen` | 招待のリンクの招待が使えない | 期限切れ・取り下げ・別の利用者宛て | `invitations.accept` のアイテムの 404・409 | 呼び出し元へ返す | 「この招待は使えません」。チームの中身は出さない | — |
| `MeScreen` | 本番の利用者の表示の出所 | #4 の `users.get` のハンドラーが無い | `self` の出所 | 既定値で続ける（`fetchSelf` の結果） | 今の自分の情報 | — |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `SCREENS` | 定数（`RouteId` から画面の部品を `lazy` で引く表） | `apps/web/src/app/App.tsx` | 16 本 |
| `SelfSource` | 型（`{ kind: "boot"; self: SelfResult } \| { kind: "read" }`。本番は `boot`、ダミーは `read`） | `apps/web/src/screens/me.tsx` | — |
| `UnlinkCurrent` | 型（`() => Promise<"done" \| "unavailable">`） | 同上 | — |
| `LinkLogin` | 型（`{ start(idp): Promise<"redirected" \| "unavailable">; resume(): Promise<LinkFlow \| null>; confirm(flowId): Promise<LinkFlow>; cancel(flowId): Promise<void> }`。`resume` は連携専用の戻り先 `/me/logins/return` から戻った後と、R14 を読み込み直した後に呼ぶ） | 同上 | — |
| `LinkFlow` | 型（流れの段 `exchanging`・`confirm_ready`（照合したアカウントを持つ）・`confirming`・`linked`・`failed`（`already_linked`・`account_unidentifiable`・`link_invalid`）） | 同上 | — |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `OrganizersScreen`・`OrganizerChatScreen`・`ApprovalsScreen`・`ApprovalDetailScreen`・`QuestionScreen`・`SprintsScreen`・`SprintStartScreen`・`SprintDetailScreen`・`ProjectSettingsScreen`・`TeamScreen`・`ProjectNewScreen`・`ExecutionScreen`・`UsageScreen`・`AuditScreen` | 共通の部品の一覧（`ui/catalog.ts` の `CATALOG`）・`PlaceholderScreen` の 5 つの状態の出し方 | `ls apps/web/src/ui` と `apps/web/src/screens/placeholder.tsx` を読む | 共通の部品は使う。5 つの状態の出し方は `ReadState` の分岐へ移し、仮の画面は消す |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| 各画面 | 生成した `normal` の見本で項目を描く（`screens.test.tsx`） | 生成した `edge` の見本（長い文字列・上限の件数・省ける項目の有り無し）で描ける | `empty`・`notFound`・`error` の出し方が表のとおり |
| `MeScreen` | 本番は `fetchSelf` の結果、ダミーは `users.get` のサンプルを出す | — | 今のログインの外しが `write.ts` を通らない |
| `ApprovalDetailScreen` | 承認は確認なしの 1 手。要約値の先頭 8 文字。設計承認ゲートの依頼で外す課題を選ぶと、アイテムに `drop_issues` が入る | 設計承認ゲートでない依頼では外す課題の欄を出さず、アイテムに `drop_issues` が無い | 理由が空の差し戻しは確定しない |
| `TeamScreen` | 招待のリンクから開くと、招待を受ける操作だけを出す | 受けた後に一般の R9 に移る | 招待のリンクで `teams.get`・`seats.list` を読まない。チームの中身と管理の操作を出さない |
| 取り消し・解除の確認のダイアログ | 理由の欄に書いた値がアイテムの `reason` に入る（`sprints.cancel` ほか、「操作の形」の表の追加の行） | 理由が空でも確定できる | 理由の欄が `fields` に無い操作でダイアログに理由の欄を出さない |

## 枠のデータ

満たす決定: 決定 2、受け入れ条件 1・17、設計文書の「文脈と制約」の枠の境目

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `useFrameData` | `apps/web/src/app/App.tsx` | 新設 | `(client: RouteClient<"frame">, io: ScreenIo, route: RouteId, params: RouteParams) => FrameState` | 枠の操作の読み出しから、件数・場所の一覧・対象のチームの役割を作る。`waiting_counts.get` はプロジェクトごとの内訳を持たないので、保留中のプロジェクトが 1 つでもある間（端末の保留の並びかメモリの保留）は件数を `null` にする。保留が解けるか表示を消した後に `waiting_counts.get` を読み直し、その値が届いてから件数を出す |
| `Screen` | 同上 | 変更 | `({ route, deps, state }) => ReactNode` | 枠のデータと、ルートごとのクライアントと役割を画面へ渡す |
| `Ready` | 同上 | 変更 | `({ deps, state }) => ReactNode` | 端末のデータを開いた結果から画面の口（`ScreenIo`）を作り直す |
| `AppFrame` | `apps/web/src/ui/app-frame.tsx` | 変更 | `(p: AppFrameProps) => ReactNode`。`places` と件数が `null`（読み込み中か読めない・保留中のプロジェクトがある）を受ける | 件数と場所の一覧を出す。`null` では件数のバッジと一覧を出さない |

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `useFrameData` | 枠の操作のどれかが読めない | 5xx・オフライン | `useScreenRead` の状態 | 既定値で続ける（その部分を `null`） | バッジや一覧を出さない。ナビゲーションの 4 つの行き先は出す | 次の読み直し |

### 内部のデータと定数

この課題が作る枠と、画面の基盤の続きの課題（[#196](https://github.com/devbasex/nd-factory/issues/196)）が作る枠の細部との境目は次のとおりである。

| 枠の部分 | 受け持つ課題 |
| --- | --- |
| ナビゲーションの 4 つの行き先と、待っている件数と止まった件数のバッジ（`waiting_counts.get`） | #28 |
| 場所の一覧の中身（`teams.list` と `projects.list` の行を、API が返す順のまま） | #28 |
| 対象のチームの `my_role` を画面へ渡すこと | #28 |
| スプリントの行き先（今のルートの `projectId`、無ければ写しの `last-project`、どちらも無ければ出さない） | #28 |
| 今の場所の題の表示・場所の一覧の並びと「チームを作る」・PC の持ち主のチームの行き先・スマートフォンの固定の帯 | #196 |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `useFrameData` | `useScreenRead`・`roleFor` | この文書の「読み出し」と「ルートごとのクライアント」 | 使う |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `useFrameData` | 件数と場所の一覧が枠の操作のサンプルから出る（`screens.test.tsx`） | `teams.list` の対象の行が 2 ページ目にある | 読めないときにバッジを出さない。保留中のプロジェクトがある間はバッジを出さず、保留が解けた後の `waiting_counts.get` の値が届いてから出す |

## ダミーのクライアント

満たす決定: 決定 5・8、受け入れ条件 1・12・17・20・24

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createDummyTransport` | `packages/contracts/src/client.ts` | 変更 | `(dummies: Readonly<Record<string, DummyDoc \| null>>, pick: () => DummyPick) => Transport` | 要求ごとに `pick` を読み、`pickDummy` が選んだ見本を返す |
| `pickDummy` | 同上 | 新設 | `(doc: DummyDoc, op: OperationDef, item: unknown, pick: DummyPick, at?: PickAt) => { status: number; body: unknown }` | 設計文書の「ダミーのクエリパラメータ」の選択順の表のとおり、要求全体の 503・アイテムの 404・空・書いた後・役割・`failure` のどれを返すかを決める。書き込みの前に `pick.replay(op.name, idempotency_key)` で確定記録を取得し、入力の指紋が記録の指紋と一致すれば保存した結果を返し、記録も件数も増やさない（`onceOnly` の項目は `null`）。指紋が違えばアイテムの 422 `idempotency_key_reused` を返す。指紋は非同期で求めるため、`pickDummy` の中では求めない。再送を照合するときは、呼び手が第 5 引数の `at.fingerprint` に `await itemFingerprintOf(item)` の値を渡す（`PickAt` は `{ index?, created?, ops?, docs?, fingerprint? }`。ほかの項目は要求の中の位置・同じ要求で作った結果の ID・操作の表・反映先の読み出しのダミー）。確定記録があるのに `at.fingerprint` が無ければ、照合できないので `TypeError` を投げる。`byProject` を持つ一覧では、アイテムの `project_ids` が 1 つだけならその鍵の見本を返し、鍵が無ければアイテムの 404 にする。行を絞らない |
| `createDummyApp` | `apps/web/src/dummy/dummy-client.ts` | 変更 | `(url: URL, win: Pick<Window, "sessionStorage" \| "document">) => DummyApp` | URL の値を読み、ダミーの fetch・認証・つながり・端末のデータ・今のログインの外しの入口を返す。仮の表示データと固定の枠を消す |
| `readDummyParams` | 同上 | 新設 | `(url: URL) => DummyParams` | `scenario`・`connection`・`role`・`failure` を読み、知らない値を既定に倒す |
| `createAfterLog` | 同上 | 新設 | `(storage: Pick<Storage, "getItem" \| "setItem" \| "removeItem">, params: DummyParams, key: CryptoKey) => Promise<AfterLog>` | 書き込みの成功を `after` の組ごとに、成功した順の並びで記録する。行を作る書き込みは何件目かと成功の結果の ID を、既にある行を変える書き込みは変える行の ID（取り下げならアイテムの `message_id`）を持つ。冪等キーごとの再送の記録を `dummyReplayOf` で作って残し（`replay`。アイテムの指紋と、`onceOnly` の場所を `null` にした成功の結果だけを持つ）、同じキーの 2 回目には記録を足さない。書き込み後の記録と再送の記録は、操作によらずどちらも端末の暗号化（`apps/web/src/offline/crypto.ts` の `seal`・`unseal`）を通して `sessionStorage` に残し、平文で書かない。どちらも利用者の入力に由来する値を持つためである。再送の記録の指紋と結果は、利用者がフォームに入力した値（招待先のメールアドレス・持ち込みのキーなど）に由来する。書き込み後の記録の判別値（`AfterEntry.discriminator`）には、利用者が選んだ値（`approvals.answer` の答えなど）が入る。暗号化のキー `key` は、呼び手の `createDummyApp` が端末のデータベースの鍵から取って渡す。ダミーの端末データ（`apps/web/src/dummy/device.ts` の `openDummyDevice`）と、書き込み後の記録・再送の記録の暗号化は、同じ鍵の用意の結果を共有し、それぞれで鍵を用意しない。別々に `readOwner` と `createOwner`（`apps/web/src/offline/db.ts`）を呼ぶと、初回の起動で両方が鍵の無いことを読み、後から作るほうの `createOwner` が `ConstraintError` で失敗するためである。別のタブが先に鍵を作って `createOwner` が `ConstraintError` になったときは、`readOwner` で保存済みの鍵を読み直して使う。この鍵は端末のデータベースに残るので、再読み込みの後も同じキーになる。`createAfterLog` は、作るときに `sessionStorage` に残した記録を `unseal` で復号して手元に読み込み、読み込み終えてから `AfterLog` を返す。`createDummyApp` はそれを待ってから送信を受け付ける。`replay`（`DummyPick.replay` へ渡す関数）は同期で、復号済みの記録を返す。保存するときは、要求を反映した後の書き込み後の記録と再送の記録を 1 つの値にまとめ、その値の全体を `seal` で暗号化し、暗号文を `sessionStorage` の同じキー（`nd.dummy.after`）へ 1 回の `setItem` で保存する。2 つのキーに分けて順に保存すると、2 回目の `setItem` が失敗したときに、先に保存した記録だけが残るためである。ダミーの書き込みは、確定済みの状態を読んで成功の結果の候補を選ぶところから、暗号化（`seal`）・`setItem`・メモリの状態の更新までを 1 つの排他区間で行う。同じタブの書き込みの要求を 1 本の Promise の鎖につなぐ。前の要求が成功または失敗で終了したら、次の要求は確定済みの状態を読んで候補を選ぶ。前の要求が暗号化か保存に失敗してメモリの状態を更新しなかった場合も、次の要求は待たずに始まる。`seal` は非同期なので、排他区間にしないと、同じタブで重なった 2 つの要求が同じ直前の状態から候補を選んで保存する値を作る。すると両方が成功を返した後に、後の保存が、先の保存の変更と再送の記録を上書きする。保存に成功したら、メモリの状態を更新して成功を返す。`seal` か `setItem` が例外を投げたら、メモリの状態を直前のまま保ち、要求全体に 503 `unavailable` を返す。保存できなかった操作に成功を返すと、利用者が再読み込みした後に操作の結果が消え、同じ冪等キーで送り直しても元の結果を受け取れないためである。`seal` が返す IV（`Uint8Array`）と暗号文（`ArrayBuffer`）は、そのまま JSON にすると中身が失われるので、どちらも Base64 の文字列に変えてから保存する。読み込むときは、Base64 の文字列を元の `Uint8Array` と `ArrayBuffer` に戻してから `unseal` に渡す。`in_progress` の判定に使う送信回数は冪等キーごとに数え、今回の送信を含む回数を `pick.attempt` で `pickDummy` に渡す（同じキーの最初の送信は 1、最初の再送は 2）。冪等キーと回数も利用者の書き込みを示す値なので、再読み込みの後も残す回数は、書き込み後の記録・再送の記録と同じ値にまとめ、`seal` で暗号化して `nd.dummy.after` に保存する。回数だけを平文の別のキーに保存しない。初回が 409 `in_progress` を返して書き込み後の記録を足さない場合も、冪等キーと回数を、候補の選択と同じ排他区間で暗号化して保存する。再読み込みの後に同じキーで再送したときは、保存した回数から数え続ける。`failure=in_progress` で初回の 409 の後に再読み込みし、同じ冪等キーで再送した場合は、保存した回数を引き継いで 2 回目として成功の見本を選ぶ。`failure=in_progress_stuck` では、再読み込みの後も 409 `in_progress` を返す。暗号化か保存に失敗したときは、ほかの記録と同じく、メモリの状態を直前のまま保ち、要求全体に 503 `unavailable` を返す。URL の値が前と違えば記録を消す。見本の上限で処理できない書き込みを、記録の前に判定する（`accepts`） |
| `createDummyClock` | 同上 | 新設 | `(storage: Pick<Storage, "getItem">) => Clock` | 作り物の基準の時刻に、`sessionStorage` の進めた量を足した時刻を返す |

- `pickDummy`
  - 事後条件: 値を作らず、`DummyDoc` の見本から選ぶだけである。行を絞らず、値を書き換えない
- `createDummyApp`
  - 副作用: `sessionStorage`（書いた後の記録・再送の記録・冪等キーごとの送信回数をまとめて暗号化した値と、時計の進めた量）と、端末のデータベースの鍵の読み出し（無ければ作成）。外へは送らない

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `createDummyTransport` | 形の未定の操作 | ダミーが無い | `doc === null` | 呼び出し元へ返す（要求全体の 503） | エラーと「もう一度」 | — |
| `createDummyTransport` | 見本の上限で処理できない書き込み | 行を作る書き込みが `AFTER_ROWS` 件を超えた・変えた後の見本が無い行を指す | `AfterLog.accepts` が偽 | 記録を足さず、成功を返さずに要求全体の 503 `unavailable` を返す | エラーと「もう一度」 | タブを開き直すか URL の値を替えると記録が消える |
| `createAfterLog` | 書き込み後の記録か再送の記録を `sessionStorage` に保存できない | 容量・ブラウザーの設定・`seal` の失敗 | `seal`・`setItem` の例外 | 書き込み後の記録と再送の記録をまとめた値の全体を `seal` で暗号化し、同じキー（`nd.dummy.after`）への 1 回の `setItem` で保存する。暗号化か保存に失敗したら、メモリの状態を直前のまま保ち、要求全体に 503 `unavailable` を返す | エラーと「もう一度」 | 保存できるようになれば、同じ冪等キーで送り直せる |
| `createAfterLog` | `sessionStorage` の値が壊れている・書き込み後の記録と再送の記録をまとめた値を復号できない | 手で書き換えた・端末のデータベースを消して鍵が替わった | JSON の解析・`unseal` の `UnreadableError` | 既定値で続ける（記録を消す） | `normal` の見本 | — |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `DummyDoc` | 型（今の項目に `byRole: { owner: unknown[]; member: unknown[] } \| null`・`after: Record<string, unknown[] \| Record<string, { row: unknown; appended?: unknown }>>`・`byProject: Record<string, unknown[]> \| null` を足す） | `client.ts` | — |
| `DummyPick` | 型（`{ scenario: DummyScenario; role: "owner" \| "member"; failure: string \| null; offline: boolean; after: (op: string, targetId: string) => readonly AfterEntry[]; attempt: (key: string) => number; replay: (op: string, key: string) => DummyReplay \| null }`。`replay` は同期の関数で、操作の名前と冪等キーの組の再送の記録 `{ fingerprint, result }` を返し、無ければ `null`。`createAfterLog` が作るときに復号して読み込んだ記録を返す） | `client.ts` | — |
| `AfterEntry` | 型（`{ write: string; discriminator?: string } & ({ kind: "create"; nth: number; resultId: string } \| { kind: "modify"; rowId: string })`。`modify` は、読み出しの側で `rowId` の行を見本の `row` に替え、見本に `appended` があれば記録の順に一覧へ足す） | `client.ts` | — |
| `AFTER_ROWS` | 定数 | `packages/contracts/src/operation.ts`（生成とダミーの両方が読む） | 5 |
| `SLOW_MS` | 定数 | `dummy-client.ts` | 2,000（今の値） |
| `DUMMY_EPOCH` | 定数 | `dummy-client.ts` | `2026-01-02T03:04:05.000Z` |
| `sessionStorage` の鍵 | 定数 | `dummy-client.ts` | `nd.dummy.after`（書き込み後の記録・再送の記録・冪等キーごとの送信回数を 1 つの値にまとめ、その全体を暗号化して置く）・`nd.dummy.params`・`nd.dummy.clockOffsetMs` |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `pickDummy` | `createDummyTransport` の `pool` | `packages/contracts/src/client.ts` を読む | 中身を `pickDummy` へ移し、`scenario=error` を 503 に変える。選び方を 2 か所に持たない |
| `readDummyParams` | `createDummyApp` の今の URL の読み取り | `apps/web/src/dummy/dummy-client.ts` を読む | 切り出して使う |
| `createAfterLog` | — | `grep -rn "sessionStorage" apps/web/src/dummy` | 該当なし。新しく作る |
| `createAfterLog` の再送の記録の暗号化と復号 | `seal`・`unseal`（`apps/web/src/offline/crypto.ts`。AES-GCM） | `apps/web/src/offline/crypto.ts` を読む | 暗号化は自前で書かず、この関数を使う |
| `itemFingerprintOf`（`packages/contracts/src/request-body.ts`） | API の冪等キーの指紋（`packages/core/src/dispatch/dispatch.ts` の `fingerprintOf`。`@noble/hashes` の SHA-256）と、Web Crypto（`apps/web/src/offline/crypto.ts` が使う `crypto.subtle`） | 2 つのファイルと `.dependency-cruiser.cjs` を読む | API とダミーの両方がこの関数を使い、規則を 1 か所に置く。`packages/contracts` は zod のほかに依存しない決まりのため `@noble/hashes` を使わず、Web Crypto の `digest`（非同期）で同じ SHA-256 を求める。比べた案と、規則を変えるときの扱いは確定仕様（`docs/specifications/contracts-and-core.md` の「アイテムの指紋」）に書く |
| `createDummyClock` | `createClock`（`@nd-factory/core/clock`） | `grep -n "export" packages/core/src/clock.ts` | 型の `Clock` だけを使う。時刻はダミーの基準から作る |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `pickDummy` | 選択順の表の 6 行（`client.test.ts`・`dummy-client.test.ts`）。2 つのプロジェクトの `project_ids` のアイテムに、それぞれのプロジェクトの `byProject` の見本を返し、行の `project_id` がアイテムのプロジェクトと同じ | 書いた後の記録があっても `empty`・`notFound`・`error` が先に効く。同じ冪等キーの 2 回目は 1 回目の成功の結果を返し、読み直しの件数が増えない | `failure` が操作の `failures` に無い理由なら何も変えない。`byProject` に無いプロジェクトでアイテムの 404 |
| `createAfterLog` | 承認の答えごとに `after.approvals.answer.<答えの語>` を選ぶ。会話の取り下げを会話の ID の組に、行の ID（`message_id`）つきで記録し、再読み込みの後の読み直しで、元の投稿に `withdrawn_at` が付いた状態と取り下げの項目の両方が出る。同じ会話へ 2 件続けて送ると、並びに 2 件が順に残り、読み直しで 2 件が別々の項目として出る | `in_progress` は 2 回目から成功、`in_progress_stuck` は 409 のまま。投稿を `AFTER_ROWS` 件送った後の取り下げも読み直しに出る | URL の値が違うと記録が消える。2 件送った後に、1 件目と 2 件目のどちらを選んで取り下げても、選んだ行だけが変わる。`AFTER_ROWS` を超えた投稿は 503 になり、成功を返さない |
| `createDummyClock` | 進めた量だけ `Date` が進む | — | — |

## 資料の本文

満たす決定: 決定 6、受け入れ条件 6・12

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `DocumentBody` | `apps/web/src/ui/document-body.tsx` | 変更 | `({ markdown, links = "app-or-github", origin }: DocumentBodyProps) => ReactNode` | 行き先の決まりを `resolveLink` に渡して、検査を通した行き先だけを描く |
| `resolveLink` | 同上 | 新設 | `(href: string, policy: LinkPolicy, origin: string) => { kind: "app"; to: string } \| { kind: "external"; href: string } \| null` | アプリのオリジンを基に解析し、決まりに合う行き先を返す |

### 処理の手順

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `resolveLink` | 解析した後のオリジンがアプリと同じで、パスが画面マップのルート | `app`（パス・クエリ・ハッシュ） |
| `resolveLink` | `app-or-github` で、オリジンが `https://github.com` | `external`（解析した後の URL） |
| `resolveLink` | `app-or-https` で、`https:` | `external`（解析した後の URL） |
| `resolveLink` | 上のどれでもない（`javascript:`・別のオリジンの画面と同じパスなど） | `null`（文字だけを描く） |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `resolveLink` | 今の `link`・`isMapPath` | `apps/web/src/ui/document-body.tsx` を読む | `isMapPath` は使う。`link` は描くだけにし、判定を `resolveLink` へ移す |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `resolveLink` | 画面のルートと `https://github.com/` の下を押せる（`ui.test.tsx`） | `https://example.com/approvals` は `app-or-github` で `null`、`app-or-https` で `external` | `javascript:`・生の HTML・画像を要素にしない |

## 翻訳

満たす決定: 決定 4、受け入れ条件 21

文言のキーは設計文書の「文言のキー」の形で置き、画面ごとの下の鍵の並びを次にそろえる。キーの一覧は翻訳のファイルが持ち、`i18n.test.ts` が `ja` と `en` のキーの集合の一致を見る。

| キーの並び | 中身 |
| --- | --- |
| `screens.<ルートの名前>.empty.title`・`.empty.next` | 空の状態の「何が無いか」と「次にすること」 |
| `screens.<ルートの名前>.items.<項目>` | 項目の見出し |
| `screens.<ルートの名前>.actions.<操作の動詞>` | 操作のボタン |
| `screens.<ルートの名前>.confirm.<操作の動詞>.title`・`.body` | 確認のダイアログ |
| `screens.<ルートの名前>.states.<状態>` | 答え済み・待っていない・処理中・確定を確かめています・確定したかを確かめられませんでした など |
| `fields.<操作の名前の . を _ にしたもの>.<項目>.label`・`.<外れ方>` | 入力欄の見出しと、外れ方ごとの文言（外れ方は「入力の検査」の表） |
| `errors.reason.<理由のコード>` | 今の並び。`credential_rotation_in_progress`・`project_transfer_in_progress`・`monthly_cap_reached` などを足す |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| 翻訳のファイル | `ja` と `en` のキーの集合が一致する（`i18n.test.ts`） | `fields` を持つ操作の項目ごとに `.label` と外れ方のキーがある | 片方にだけキーを足すと落ちる。画面のコードの文言の直書きを lint が落とす |

## 依存関係の検査

満たす決定: 決定 2、受け入れ条件 26、I14

`.dependency-cruiser.cjs` の `forbidden` に規則 `screens-use-route-client-only` を足す。`from` は `^apps/web/src/screens/` である。`to` は `^packages/contracts/src/client\.ts$`・`^apps/web/src/offline/api-transport\.ts$`・`^apps/web/src/offline/send\.ts$` の 3 つである。`dependencyTypesNot: ["type-only"]` にして、型だけの import は通す。`tools/test/deps-config.test.ts` に、画面のファイルが `createOperationClient` を import する違反例で落ちることと、`import type { ApiReply }` が通ることを足す。

## e2e

満たす決定: 決定 8、受け入れ条件 1・2・17・22・23、設計文書の「非機能の実現方式」

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `recordTiming` | `apps/web/e2e/support/measure.ts` | 変更 | `(scene: string, ms: number, setting: NetworkSetting \| undefined, info: Pick<TestInfo, "project" \| "workerIndex">) => Promise<void>` | `test-results/timings/<プロジェクト>-<ワーカー>.json` に、今回の実行の ID（環境変数 `ND_TIMINGS_RUN`）・CI 全体の値（`ND_TIMINGS_CI_RUN`。無ければ `null`）・shard の番号（`run.json` の `config.shard`。無ければ `null`）と一緒に足す |
| `countActions` | `apps/web/e2e/support/measure.ts` | 変更 | `(page: Page, end: Locator) => { tap(locator: Locator): Promise<void>; result(): Promise<Count> }` | 利用者の操作で開いたページだけを数える。`result` は終わりの表示（`end`）が出るのを待ってから数を返し、確定の結果として画面が自分で移った先（開始の成功の後の R5）をページに数えない |
| `clearTimings` | `apps/web/e2e/support/timings-setup.ts` | 新設 | `(config: FullConfig) => Promise<void>`（`globalSetup` の既定の書き出し） | `test-results/timings/` と前の `test-results/timings.json` を消し、今回の実行の ID を `ND_TIMINGS_RUN` に置く。`config.shard` と、範囲の指定（`ND_TIMINGS_SCOPE`。無ければ `full`）と、CLI の絞りの有無（`process.argv` の `--last-failed`・`--project`・`--grep`・`--grep-invert`・ファイルの指定）を `test-results/timings/run.json` に書く |
| `teardown` | `apps/web/e2e/support/merge-timings.ts` | 新設 | `(config: FullConfig) => Promise<void>`（`globalTeardown` の既定の書き出し。Playwright は `FullConfig` を渡して呼ぶ） | `run.json` の範囲を読み、`mergeTimings` を呼ぶ。範囲が `full` なのに `config.shard` か CLI の絞りがあれば、範囲の指定の誤りとして例外を投げる。`full` なら `required: "all"`、`partial` なら `required: "scheduled"` を渡す |
| `mergeTimings` | 同上 | 新設 | `(o: { dirs: readonly string[]; runIds: "current" \| { ciRun: string }; required: "all" \| "scheduled"; projects: readonly string[] }) => Promise<void>` | 集めるだけの関数で、Playwright の引数を受けない。`runIds` が `current` なら今回の実行の ID のファイルだけを、`{ ciRun }` ならその CI 全体の値を持つファイルだけを読み、幅と場面の名前を付けて `test-results/timings.json` にまとめる。続けて、`required` が `all` なら `BUDGET_SCENES` × `projects` の 33 組、`scheduled` なら `TimingsReporter` が書き出した受け持った組がそろうかを確かめ、足りなければ例外を投げる。`ciRun` のときは、記録の shard の番号が 1 から総数まですべてそろうことも確かめる |
| `main` | `apps/web/e2e/support/merge-timings-cli.ts` | 新設 | `(argv: readonly string[]) => Promise<number>` | 全 shard を集めるジョブの入口。`--all --ci-run <値> --dir <取り込んだ成果物のディレクトリ>…` を読み、`mergeTimings({ dirs, runIds: { ciRun }, required: "all", projects })` を呼ぶ。`projects` は `playwright.config.ts` の幅の名前から取る。足りなければ終了コード 1 |
| `TimingsReporter.onBegin` | `apps/web/e2e/support/timings-reporter.ts` | 新設 | `(config: FullConfig, suite: Suite) => void` | `suite.allTests()` から手数の目標のテスト（場面の注記を持つもの）を選び、場面と幅（プロジェクトの名前）の組を、今回の実行の ID と一緒に `test-results/timings/scheduled.json` に書く。この組は `partial` の範囲にだけ使い、`full` の範囲を決めない |
| `prepareCombo` | `apps/web/e2e/matrix.spec.ts` | 新設 | `(page: Page, route: RouteDef, combo: Combo) => Promise<void>` | 組の始めに端末のデータベースとダミーの記録を消し、「組ごとの準備」の表のとおり写しと確定待ちを作る |
| `expectedFor` | 同上 | 新設 | `(route: RouteDef, combo: Combo) => Expectation` | 設計文書の「オンラインの空と見つからないの出し方」とオフラインの表から、組の期待を作る |

- `mergeTimings`
  - 副作用: `dirs` の下を読み、`test-results/timings.json` を書く
- shard に分けた CI: 各 shard のジョブは `ND_TIMINGS_SCOPE=partial` と同じ `ND_TIMINGS_CI_RUN` を付けて打ち、`test-results/timings/` を `timings-<shard の番号>` の名前の成果物としてアップロードする。集めるジョブは、すべての成果物を `test-results/shards/<番号>/` に取り込み、`main` を `--all --ci-run <値>` で呼ぶ。今の CI は shard に分けないので、既定の `full` のまま `teardown` が 33 組を確かめる

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `recordTiming` | 絞りが決めた値でない | テストの誤り | 今の照合 | 止める | テストが落ちる | テストを直す |
| `mergeTimings` | 記録のファイルが無いか、確かめる範囲の場面か幅か shard が足りない | 手数の e2e の計測の漏れ・shard の成果物の取り込み漏れ | 実行の ID か CI 全体の値のファイルの読み出しと、確かめる範囲（`all` は 33 組、`scheduled` は受け持った組）の照らし | まとめた記録を書いた後に止める（例外を投げる） | 足りない場面と幅と shard を出し、Playwright の実行か集めるジョブが失敗の終了コードで終わる | 計測を直して打ち直す。`partial` では、受け持たない組の不足で落とさない |
| `teardown` | 範囲が `full` なのに `config.shard` か CLI の絞りがある | 呼び出し側の指定の誤り | `run.json` | 止める（例外を投げる） | 「絞った実行は ND_TIMINGS_SCOPE=partial を付ける」を出して失敗 | 範囲を指定して打ち直す |
| `prepareCombo` | 組の失敗 | 画面の誤り | `expect` | 止める | 失敗の文に組の URL を出す | 同じルートと幅の残りの組は打たれず、結果にも出ない（1 つのテストで組を順に回す決定 8 の代償） |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `COMBOS` | 定数（`scenario` の 5 値 × `connection` の 3 値） | `matrix.spec.ts` | 15 組 |
| `A11Y_TAGS` | 定数 | `a11y.spec.ts` | `["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]` |
| `TIMINGS_DIR` | 定数 | `measure.ts` | `test-results/timings` |
| `BUDGET_SCENES` | 定数（手数の目標の 11 場面の名前。`budget.spec.ts` はこの定数からテストを作る） | `e2e/support/budget-scenes.ts` | screens.md の手数の目標の表の 11 行 |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `mergeTimings` | `recordTiming` の今の書き方 | `apps/web/e2e/support/measure.ts` を読む | 使えない。1 つのファイルを読んで書き直すため、同時に書くと上書きする |
| `prepareCombo`・`expectedFor` | `e2e/support/network.ts`・`releases.ts`・`ROUTES` | `ls apps/web/e2e/support` | `ROUTES` は使う。端末のデータを消す部品は無いので作る |

`@axe-core/playwright`（LIB1）は `apps/web/package.json` の開発の依存に足す。

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `mergeTimings`・`teardown`・`main` | 3 つの幅のワーカーのファイルが 1 つにまとまり、`BUDGET_SCENES` の 11 場面がどの幅にもある（`apps/web/test/merge-timings.test.ts` で作り物のファイルを置いて呼ぶ。`budget.spec.ts` はまとめた記録を読まない）。`teardown` を `FullConfig` を渡して呼べる（`playwright.config.ts` の `globalTeardown` が指す既定の書き出しが `FullConfig` を受ける関数であることを見る）。`main` が、同じ CI 全体の値を持つ 2 つの shard の成果物のディレクトリから 33 組をそろえる | ワーカーが 1 つ。`partial` で、`--shard=1/2` の受け持った組だけの記録がそろえば通る。`partial` で、1 つの幅だけの打ち直しで、その幅の記録がそろえば通る | 記録が無いか、`full` で場面が 1 つ欠けると例外を投げる。`full` で場面のテストの注記を 1 つ消し、受け持った組が 32 組になっても例外を投げる。`full` のまま `config.shard` があると例外を投げる。`main` で shard が 1 つ欠けるか、別の CI 全体の値の記録だけがあると失敗する。前の実行の ID のファイルを数えない |
| `countActions` | 開始のシナリオ（R3 → R4 → 始める → R5 の「始めました」）が 1 ページで数えられる（`budget.spec.ts`） | — | 「始めました」が出る前に `result` が戻らない。利用者の操作でもう 1 ページ開くと 2 ページになる |
| `prepareCombo` | 各組が準備の表の写しと確定待ちの件数から始まる | `slow` で写しが無く読み込み中を出す | 前の組の写しで `slow` を描くと落ちる |
