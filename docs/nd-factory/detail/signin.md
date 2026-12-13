---
covers:
  - "apps/api/src/entries/github-idp-fn.ts"
  - "apps/api/src/modules/github-idp/**"
  - "apps/api/src/modules/users/{cognito-admin,link,unlink,sessions,readers,writes}.ts"
  - "packages/core/src/auth/verify-login-link.ts"
  - "apps/web/src/auth.ts"
  - "apps/web/src/app/{boot,link-flow,session-client,signout}.ts"
  - "apps/web/src/offline/{login-store,pending-store,signout-flag,unlink-outcome}.ts"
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

## 異常系

| 起きたこと | 扱い |
| --- | --- |
| つなぐ先のログインが、別の利用者のもの | 拒む。1 つのアカウントは 1 人にだけ結ぶ |
| 最後のログインを外そうとした | 拒む。入れない利用者を作らない |
| 外す途中で応答が届かない | 画面は結果だけを尋ねる要求で確かめ、外す処理を 2 回起こさない |
| Cognito を消した後に記録で落ちた | 予約の行から続きを行う。やり直しても同じ結果になる |
| つながらないままサインアウトした | 端末の情報をすぐ消し、サーバーのセッションは、つながってから止める |
| GitHub の仲介が止まっている | Google のサインインは影響を受けない |
| 同じ認可コードが 2 回来た | 2 回目を拒む |

## 決めたことと理由

- **GitHub の仲介を自分で持つ**。GitHub のサインインは OIDC でないので、Cognito に直につながらない。別のサービスに頼むと、設置する人が契約と秘密を増やすことになる
- **GitHub の利用者を数値の ID で見分ける**。ログイン名は変えられ、空いた名前を別の人が取れる
- **署名の鍵を KMS の中に置く**。鍵を取り出せる所に置くと、漏れたときにだれにでもなりすませる
- **GitHub の設定が無い設置では、仲介を作らない**。使わない端点を公開しない
- **認可コードは、交換が成功した後に使用済みにする**。先に使用済みにすると、GitHub の一時の失敗でサインインをやり直せない
- **ログインを外す処理を予約から始める**。Cognito と自分のテーブルは 1 つのトランザクションにならない。途中で落ちても、予約を見れば続きが分かる。同時に 2 つの処理が進まないよう、実行の権利にも期限を付ける
- **止めたセッションを、token の期限が切れるまで覚えておく**。発行済みの token は取り上げられないので、書き込みのたびに照合する
- **token をブラウザーの平文の保存場所に置かない**。保存するのは、取り出せない鍵で暗号化したものだけである

細かい仕様は [GitHub のサインインの仲介](../../specifications/github-signin-broker.md) と [ログインの解除とセッションの守り](../../specifications/login-unlink-and-session-guards.md) にある。

## これから作るもの

- 退会と、利用者のデータの削除。チームの外の人へ広げる前に要る
- 人に限る確定での、その場の人の確認（再認証）。求めるかどうかが未決である
