---
covers:
  - "apps/web/src/screens/local/browser-choices.tsx"
  - "apps/web/src/screens/local/browser-presence.tsx"
---
# 別の PC とスマートフォンから、つなぐ Chrome を選ぶ

会話を開いている端末とは別の PC の [手元の Chrome](../local-browser.md) を、会話の [カード](browser-card.md) から選んでつなぐ。選べるのは、本人が登録し、「すべてのサイト」を許し済みで、nd-factory のどれかのページを開いている Chrome である。[接続専用のページ](browser-card.md#接続専用のページ) だけを開いていてもよい。フィーチャートグル `local_browser` が On の人だけが使える。

## 流れ

```mermaid
sequenceDiagram
    participant P as 選ばれる PC のフロント
    participant A as API
    participant S as 会話を開いた端末
    loop 15 秒ごと
        P->>A: local_browsers.report（今の状態）
    end
    S->>A: local_browsers.list
    A-->>S: 登録した Chrome と、選べるか
    S->>A: browser_connections.choose
    P->>A: 次の local_browsers.report
    A-->>P: 選ばれた接続
    P->>A: browser_connections.open（拡張機能の署名つき）
    A-->>S: 一覧の状態が「つながっている」になる
```

選ぶことは、つなぐ頼みを渡すだけで、チケットは作らない。つなぐのは、選ばれた PC のフロントで、[押さずにつなぐ](browser-card.md#押さずにつなぐ) ときと同じ署名と確かめを通る。

## 決まり

| 決まり | 理由 |
| --- | --- |
| 知らせるのは、拡張機能と話せるページのうち、同じ Chrome で 1 つだけ（Web Locks の `nd-browser-presence`）。裏にあっても続ける。アプリの窓と、登録していない Chrome は知らせない。知らせるコードは、フィーチャートグルが On の人だけが読み込む | 開いたページの数だけ API を呼ばない。アプリの窓は接続を持てない。最初に読む JS を増やさない |
| 状態は、つなげる（`ready`）・ほかの接続に使っている（`in_use`）・「すべてのサイト」をまだ許していない（`not_allowed`）の 3 つ。[許し済みかに答えない前の版の拡張機能](browser-card.md#押さずにつなぐ) も `not_allowed` にする。知らせが 50 秒止まれば、開いていない（`closed`）と読む | 選べない理由を、次にすることと一緒に出せる。知らせは 2 回失敗しても続いているとみなす |
| `ready` でない Chrome は、一覧に理由を添えて押せない形で出し、API も 409 `local_browser_not_open` で断る | 使っている AI の操作を止めない。初めて許すのは、その PC の前にいる本人だけにする |
| 選べるのは、まだつながっていない頼みだけ。ほかは 409 `browser_connection_closed` で断る | 本人が終わらせた接続を生き返らせない |
| 選んだことは 60 秒で消える。その間につながらなければ、カードにそう出し、選び直せる。選び直すと、前に選んだ Chrome には渡さない | PC が眠っていても、カードで待ち続けない。2 台がつなぎに行かない |
| 本人が「切断」を押したセッションでも、選べばつなぐ。本人がほかの Chrome を選んでいる間は、押さずにつなぐ処理は待つ | 選ぶことは、本人が「接続」を押すのと同じである |
| 会話を開いている Chrome は一覧に出さない | カードの「接続」でつなぐ |
| 知らせは、登録の行と分けた行（表 `users` の `BROWSER_PRESENCE#`）に置き、最後の知らせから 1 日で消す | 登録の行に書くと、知らせるたびに版が進み、名前の変更が断られる |
| 選んでから操作できるまで、知らせの間隔の 15 秒ほど待つ。間隔は短くしない | AI の側が待つ 50 秒に収まる。1 台が 1 日 8 時間・月 20 日開いて約 4 万回で、押し出す経路を足すほどの量ではない（Value 6） |

つないだページを読み直すか閉じると、接続は切れる。押さずにつなぎ直すのは、同じセッションの会話か接続専用のページを開いているときだけなので、ほかのページで選ばれていた Chrome には、次の頼みでもう一度選ぶ。PC を任せて離れるときは、接続専用のページを開いておくとよい。

## 守り

[脅威と守り](../local-browser.md#脅威と守り) の表のうち、この範囲に当たる行である。

| # | 守り | テスト |
| --- | --- | --- |
| T12-1 | 本人が「切断」を押したセッションでは、本人が選ぶまでつながない。委任（AI のエージェント）と、[ミッションの証明](../mission-freedom.md#受ける側でできていること)（ミッションのセッションの AI）は選べず、API が 403 `human_only` で断る | `apps/web/e2e/browser-connection.spec.ts`・`apps/api/test/modules/mission-table.test.ts`・`apps/api/test/modules/browser-connections.test.ts` の「ほかの端末から Chrome を選ぶ」 |
| T12-6 | 選んだだけではつながらず、選ばれた Chrome の署名が要る。ほかの人の Chrome は選べず、ほかの人は選べない | 同じ API のテスト |
| T12-7 | 許していない Chrome は、選ばれてもつながず、許す窓も出さない | `apps/web/test/browser-connection.test.tsx` の「選ばれる側の Chrome」 |

残るものは 1 つある。本人のサインインを盗んだ人は、開いている許し済みの Chrome を、離れた所から本人のセッションにつなげる。つないでいる間は、選ばれた PC に帯か接続専用のページの表示と、アイコンの印と、Chrome の警告の帯が出て、どれからも 1 回で切れる。

## どのテストで確かめるか

| 確かめる場面 | テスト | 壊したら落ちること |
| --- | --- | --- |
| スマートフォンの会話から、接続専用のページだけを開いている PC と、会話でないページを開いている PC を選ぶ | e2e（`browser-connection.spec.ts`） | 選べる先に出ない。つながらないか、操作できない。開いていない Chrome を選べる。スマートフォンから切れない |
| 選ぶ・待つ・つながらない・選べない理由・英語 | 単体（`browser-connection.test.tsx`） | 理由が出ない。待ち続ける。選び直せない |
| 選ばれる側で、許していない・登録していない・使っている・もう終わった頼み・裏のページ・アプリの窓 | 同じファイル | つなぐか、窓が出る。知らせが止まる |
| 知らせる・選ぶ・選び直す・時間が過ぎる・本人以外・委任・ミッションの証明 | API（`browser-connections.test.ts`・`mission-table.test.ts`・`local-browsers.test.ts`） | 選んでいない Chrome に渡る。ほかの人か AI に選ばれる。登録の版が進む |
| フィーチャートグル `local_browser` を Off にする | e2e・API | API を呼ぶか、`feature_disabled` のほかの答えが返る |
