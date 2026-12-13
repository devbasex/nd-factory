---
covers:
  - "apps/api/src/entries/github-idp-fn.ts"
  - "apps/api/src/modules/github-idp/**"
  - "apps/api/src/modules/users/cognito-admin.ts"
  - "apps/api/src/modules/users/link.ts"
  - "apps/api/src/modules/users/unlink.ts"
  - "apps/api/src/modules/users/sessions.ts"
  - "apps/api/src/modules/users/readers.ts"
  - "apps/api/src/modules/users/writes.ts"
  - "packages/core/src/auth/verify-login-link.ts"
  - "apps/web/src/auth.ts"
  - "apps/web/src/app/boot.ts"
  - "apps/web/src/app/link-flow.ts"
  - "apps/web/src/app/session-client.ts"
  - "apps/web/src/app/signout.ts"
  - "apps/web/src/offline/login-store.ts"
  - "apps/web/src/offline/pending-store.ts"
  - "apps/web/src/offline/signout-flag.ts"
  - "apps/web/src/offline/unlink-outcome.ts"
  - "apps/web/src/screens/signin.tsx"
---
# サインインとログイン

Google か GitHub でサインインし、2 つを同じ利用者につなぐ・外す、サインアウトするまでを受け持つ。パスワードは持たない。Cognito が token を発行し、nd-factory は「どのログインがどの利用者か」と「どのセッションを止めたか」を持つ。

## モジュールの構成

| まとまり | 場所 | 責務 |
| --- | --- | --- |
| GitHub の仲介 | `modules/github-idp/` | GitHub の OAuth を、Cognito が受けられる OIDC に翻訳する |
| ログインとセッション | `modules/users/` | 利用者を作る・ログインをつなぐ・外す・セッションを止める |
| つなぐ相手の確認 | `auth/verify-login-link.ts` | つなぐ先のログインが本人のものかを確かめる |
| 画面の起動 | `apps/web/src/app/boot.ts` ほか | サインインから最初の画面まで、サインアウト、つなぐ流れ |
| 端末の保存 | `apps/web/src/offline/` の一部 | ログイン情報とサインアウトの途中の状態 |

## サインインの流れ

```mermaid
sequenceDiagram
    participant U as 利用者
    participant W as 画面
    participant C as Cognito
    participant G as GitHub の仲介
    participant A as API
    U->>W: サインイン
    W->>C: 認可の画面へ
    opt GitHub を選んだ
        C->>G: OIDC の認可を求める
        G->>G: GitHub で確かめ、KMS の鍵で ID の token に署名する
        G-->>C: GitHub の数値の ID
    end
    C-->>W: token（メモリだけに置く）
    W->>A: sessions.create
    A->>A: ログインに結ぶ利用者を探すか作り、サインインを記録する
    A-->>W: 利用者
    W->>W: ログイン情報を暗号化して端末に保存する
```

ログイン情報の保存は、API がセッションを受けた後に行う。先に保存すると、API が拒んだログインで次も開いてしまう。

2 つ目のログインをつなぐときは、つなぐ側で流れを始めてから、もう一方でサインインし、戻ってから確定する。10 分で切れる。メールアドレスが同じというだけでは自動でつながない。片方のアカウントを取られた人の利用者が、もう片方からも開くことになるためである。

## GitHub のサインインの仲介

Cognito は、ID の token を出す OIDC のサービスだけを受ける。GitHub は利用者のサインインで ID の token を出さないので、間に 5 つの端点だけの関数 `github-idp-fn` を置く。端点の形は [API の設計](../../design/api.md#github-のサインインの仲介の端点)、渡す属性は [データの設計](../../design/data.md#github-の主体と属性の対応) にある。

GitHub の認可コードと access token は、そのまま通す。GitHub の client secret は Cognito が要求に載せて送り、仲介は保存しない。持つのは使った認可コードの記録だけである。

| 設定のファイル | 作るもの |
| --- | --- |
| `login.github` が無い | Google だけ |
| `login.github` だけがある | client secret を入れる秘密を足す |
| `login.github.client_id` もある | 仲介の関数と端点・Cognito の接続先 `github`・署名の鍵を足す |

端点には認証が無い。費用と GitHub への呼び出しが増え続けないよう、端点ごとに毎秒 5 要求・瞬間 10 までに絞る。ログに書くのは、端点・結果の種類・応答の状態・時間だけである。token・認可コード・GitHub の ID・メールアドレス・URL の問い合わせの値は書かない。

### 署名の鍵と差し替え

鍵は KMS の中にあり、取り出せない。設定のファイルの枠（2 つまで）ごとに 1 本を作る。差し替えは 3 回の反映で行い、KMS を手で操作しない。

| 回 | 変えること | 反映の前に待つこと |
| --- | --- | --- |
| 1 | `signing_keys` に新しい枠を足す | — |
| 2 | `active_signing_key` を新しい枠にする | 1 から 1 時間以上。Cognito が新しい公開鍵を読むのを待つ |
| 3 | 古い枠を外す | 2 から 5 分より長く。古い鍵で署名した token が切れるのを待つ |

署名に使う前から公開し、使わなくなってからも token の寿命の間は公開するので、途中でもサインインは止まらない。

## 異常系

| 起きたこと | 扱い |
| --- | --- |
| つなぐ先のログインが、別の利用者のもの | 拒む。1 つのアカウントは 1 人にだけ結ぶ |
| 最後のログインを外そうとした | 拒む。入れない利用者を作らない |
| 外す途中で応答が届かない | 画面は結果だけを尋ねる要求で確かめ、外す処理を 2 回起こさない |
| Cognito を消した後に記録で落ちた | 予約の行から続きを行う。やり直しても同じ結果になる |
| つながらないままサインアウトした | 端末の情報をすぐ消し、サーバーのセッションは、つながってから止める |
| GitHub の仲介が止まっている・絞りを超えた | GitHub のサインインだけが失敗する。Google は影響を受けない |
| GitHub の主のメールアドレスを得られない | サインインは通し、確認済みでないと伝える。前の確認済みの印を残すと、古いアドレスで招待を受けられる |
| 同じ認可コードが 2 回来た | 2 回目を拒む |

## 決めたことと理由

- **1 つの IdP のアカウントを 1 人にだけ結ぶ**（決定 99）。アカウントをキーにした行を、利用者のログインの行と同じトランザクションで作る。索引は遅れて追い付くので、重なりを防げない
- **GitHub の仲介を自分で持つ**（決定 143）。別のサービスに頼むと、設置する人が契約と秘密を増やすことになる。既製の部品は、常に動くサーバーが要るか、署名の鍵を配布物に含める
- **GitHub の認可コードと token をそのまま通す**（決定 144）。自分で発行すると、途中の状態と別の秘密を持つことになる
- **仲介を API と別の関数にする**（決定 148）。署名の権限を API に持たせず、仲介への大量の呼び出しが API の枠を使い切らない
- **GitHub の利用者を数値の ID で見分ける**（決定 145）。ログイン名は変えられ、空いた名前を別の人が取れる。メールアドレスは、主のアドレスと GitHub の確認の有無をそのまま渡す
- **つなぐときは、GitHub にアカウントを選ばせる**（決定 147）。Cognito が送る `prompt` の `login` と `select_account` を、GitHub の `select_account` に変える。ふつうのサインインでは付けず、手数を増やさない。GitHub はサインインのやり直しを求められないので、本人の確認には使えない
- **署名の鍵を KMS の中に置く**（決定 146）。鍵を取り出せる所に置くと、漏れたときにだれにでもなりすませる。KMS の自動の差し替えは、この種類の鍵では使えない
- **GitHub の設定が無い設置では、仲介を作らない**。使わない端点を公開しない
- **認可コードは、交換が成功した後に使用済みにする**。先に使用済みにすると、GitHub の一時の失敗でサインインをやり直せない。認可コードを知った人が、偽の client secret で先に使うこともできる
- **ログインを外す処理を予約から始める**。Cognito と自分のテーブルは 1 つのトランザクションにならない。途中で落ちても、予約を見れば続きが分かる。同時に 2 つの処理が進まないよう、実行の権利にも期限を付ける
- **止めたセッションを、token の期限が切れるまで覚えておく**。発行済みの token は取り上げられないので、書き込みのたびに照合する
- **token をブラウザーの平文の保存場所に置かない**。保存するのは、取り出せない鍵で暗号化したものだけである

細かい仕様は [GitHub のサインインの仲介](../../specifications/github-signin-broker.md) と [ログインの解除とセッションの守り](../../specifications/login-unlink-and-session-guards.md) にある。

### 未確認のまま残ること

検証環境のサインインで確かめる。

- Cognito が仲介を待つ時間と、公開鍵を読み直す間隔。差し替えの「1 時間以上」を裏付ける値が無い
- メールアドレスを返さないサインインで、Cognito が前の確認済みの印を消すか。消さないなら、サインインを失敗させる形に改める
- GitHub のアカウントが 1 つのとき、選ぶ画面で別のアカウントを足せるか
- 偽の client secret の呼び出しで、GitHub が認可コードを使用済みにするか
- Cognito が仲介へ `nonce` を送って照合するか。token の更新で仲介を呼ぶか

## これから作るもの

- 仲介の書き込みの権限を、使った認可コードの行（`GHCODE#`）だけに限る条件（`dynamodb:LeadingKeys`）。今はテーブルの単位で許しており、同じテーブルに利用者の行がある
- 退会と、利用者のデータの削除。チームの外の人へ広げる前に要る
- 人に限る確定での、その場の人の確認（再認証）。求めるかどうかが未決である
