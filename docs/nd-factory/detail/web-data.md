---
covers:
  - "apps/web/src/app/device.ts"
  - "apps/web/src/app/device-view.ts"
  - "apps/web/src/offline/api-transport.ts"
  - "apps/web/src/offline/authz.ts"
  - "apps/web/src/offline/authz-generation.ts"
  - "apps/web/src/offline/cache-store.ts"
  - "apps/web/src/offline/connectivity.ts"
  - "apps/web/src/offline/conversation.ts"
  - "apps/web/src/offline/crypto.ts"
  - "apps/web/src/offline/db.ts"
  - "apps/web/src/offline/direct-records.ts"
  - "apps/web/src/offline/erase.ts"
  - "apps/web/src/offline/guarded-commit.ts"
  - "apps/web/src/offline/held-store.ts"
  - "apps/web/src/offline/item-build.ts"
  - "apps/web/src/offline/migrate.ts"
  - "apps/web/src/offline/operation-classes.ts"
  - "apps/web/src/offline/outbox.ts"
  - "apps/web/src/offline/quarantine.ts"
  - "apps/web/src/offline/resend-time.ts"
  - "apps/web/src/offline/revocation.ts"
  - "apps/web/src/offline/send.ts"
  - "apps/web/src/offline/send-wait.ts"
  - "apps/web/src/offline/snapshot-kinds.ts"
  - "apps/web/src/offline/sync.ts"
  - "apps/web/src/sw/**"
  - "apps/web/src/screens/held-list.tsx"
  - "apps/web/src/screens/shared/foreground-polling.ts"
  - "apps/web/src/screens/shared/read.ts"
  - "apps/web/src/screens/shared/use-writer.ts"
  - "apps/web/src/screens/shared/visible-reload.ts"
  - "apps/web/src/screens/shared/write.ts"
  - "apps/web/src/screens/shared/read-state.tsx"
  - "apps/web/src/screens/shared/reload-failed.tsx"
---
# 画面のオフラインとデータ

画面が API とやり取りするデータを、つながらないときも含めて受け持つ。受け取ったものを暗号化して端末に写し、押した操作を端末に貯め、つながってから送る。

**本番の画面がいま使うのは、API へ送る部分と、読み直しと、ログイン情報の保存だけである。** 写し・送る列・そろえ方は作り終えてテストと見本のモードで動くが、本番の起動にはつないでいない。

## モジュールの構成

| まとまり | 場所 | 責務 |
| --- | --- | --- |
| 通信 | `offline/api-transport.ts`・`send.ts` | ログインを付けて送る。やり直せる失敗を見分ける |
| 読み直し | `screens/shared/` の一部 | 画面が前にある間だけ読み直す。書く操作と失敗の表示 |
| 暗号と保存 | `offline/crypto.ts`・`db.ts`・`cache-store.ts` | 取り出せない鍵で暗号化し、IndexedDB に置く |
| 送る列 | `offline/outbox.ts`・`held-store.ts` ほか | 貯める・順に送る・確かめ直す |
| 権限と消去 | `offline/authz.ts`・`revocation.ts`・`erase.ts` ほか | 見えなくなったものを端末からも消す |
| 画面の殻 | `sw/` | 画面のプログラムを端末に残し、つながらなくても開けるようにする |

## 操作の 3 つの扱い

| 扱い | 当てる操作 | 理由 |
| --- | --- | --- |
| 先に映して、後で送る | 取り消せる操作 | 待たずに次へ進める |
| 押したことを残し、つながってから照合して確定する | 取り消せない操作（承認・問いへの答え・スプリントの取り消し・割り当ての移し・プロジェクトを閉じる） | 離れている間に中身が変わったものを、古い材料で確定しない |
| つながってから押す | サーバーの応答が無いと意味の無い操作（token の発行など） | 貯めても、利用者が結果を受け取れない |

確定を待つ操作は、押したときの版を一緒に残す。つながったとき、版が違えば送らずに保留の一覧へ置き、利用者が新しい中身を見て決め直す。

## 異常系

| 起きたこと | 扱い |
| --- | --- |
| 送ったが応答が届かない | 同じ冪等キーで送り直す。2 回実行されない |
| ログインの期限が切れた | 更新してから続ける。更新できなければサインインへ戻し、貯めたものは残す |
| チームから外された | 写しを消し、貯めた操作は送らずに保留へ移す。消す途中で古い応答が届いても、世代が違うので書き戻さない |
| 別の人がサインインした | 前の人のデータを読ませない |
| 暗号の鍵を失った | 写しを捨てて読み直す。送っていない操作は消さずに残し、読めないと示す |
| 保存済みの形が古い | 新しい形へ移す。移せないものは隔離し、ほかを止めない |
| 新しい画面が配られた | 開いている画面は入れ替えず、次に開いたときに使う |

## 決めたことと理由

- **端末のデータを暗号化する**。端末を失くしたり、ほかの人が保存先を開いたりしても、承認資料や会話を読めないようにする。鍵は、プログラムからも取り出せない形で持つ
- **写しは 14 日で消す**。出張や休みをまたいで読めれば足りる。長く残すほど、失くしたときの害が大きい
- **取り消せない操作を、つながらない間に確定しない**。画面に「確定した」と出してから取り消されると、利用者は何を信じてよいか分からない
- **Service Worker には画面のプログラムだけを置く**。API の応答を置くと、暗号化も、権限を失ったときの消去も通らない
- **画面の途中でプログラムを入れ替えない**。新旧が混ざると、保存した形を読み違える
- **利用者が貯めた操作を、黙って消さない**。権限を失った・形が古い・鍵が無いときも、保留か隔離に移す。送ったつもりの操作が消えると、利用者は気づけない
- **見えない画面では読み直さない**。電池と通信と費用を使うだけである

細かい仕様は [通信](../../specifications/screen-api-transport.md) と [端末のデータ](../../specifications/screen-offline-data.md) にある。

## これから作るもの

- 本番の画面を、写しと送る列につなぐこと。サインインの情報の保存を、同じ仕組みへそろえてから切り替える
- 通知を受けて、承認の画面を直に開くこと
