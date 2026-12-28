# オンボーディングのモック

オンボーディング。シナリオを選ぶ・リポジトリを作る・聞き取り・掘り下げ・要件の案・作り始めるを、通常モードとビギナーモードで最後まで押して試せる。問いは `packages/contracts/data/scenarios/` のシナリオの定義から読む。

## 見方と直した後の確かめ

このモックは、形の正本のシナリオの定義（`packages/contracts/data/scenarios/`）と上限（`packages/contracts/data/onboarding-limits.json`）を読むので、サーバーは `docs/nd-factory/mock` でなくリポジトリの根を配る。http://127.0.0.1:8000/docs/nd-factory/mock/onboarding/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/onboarding/index.html npm run mock:up` で開く（`mock:up` が 2 つをイメージの同じパスに焼き込む）。設計は [オンボーディング](../../onboarding.md) にある。文を直すときは定義を直す。

```bash
python3 -m http.server --bind 127.0.0.1 8000
```

リポジトリも Issue も実際には作らない。モックの「作る」はリポジトリとプロジェクトを 1 回で作って見せるが、設計で確定を待つのはプロジェクトだけで、リポジトリ・Issue・セッションは AI が直に作る（[作り始める](../../onboarding.md#作り始める)）。掘り下げの問いは定義の例を順に出し、要件の「最初に作る範囲」と「後で足すもの」は見本の文である。実際は AI が答えに合わせて書く。

上端の帯で次を選ぶ。実際のフロントには、この帯を出さない。

| 選ぶもの | 値（URL の末尾） |
| --- | --- |
| モード | `?mode=` の後に、`standard`（通常モード）・`beginner`（ビギナーモード）。途中で替えても、答えは残る |
| 場面 | `&scene=` の後に、`start`（シナリオを選ぶ）・`repo`（リポジトリを作る）・`ask`（聞き取り）・`probe`（掘り下げ）・`review`（要件の案）・`done`（作り始めた） |
| シナリオ | `&scenario=` の後に、`browser-game`・`phone-game`・`free`。場面を直に開くときに使う |
| 幅 | `&view=` の後に、`phone`（390 px）・`pc` |
| 配色 | `&color=` の後に、`light`・`dark` |

モックか定義を直したら、`node docs/nd-factory/mock/onboarding/check.mjs http://127.0.0.1:8000/docs/nd-factory/mock/onboarding/index.html` を打つ。定義が設計書の決まりを守ることは `packages/contracts/test/onboarding.test.ts` が確かめる。check.mjs は、360・768・1280 px と明暗とモードと場面の組ではみ出さないこと、2 つのモードと 3 つのシナリオのどれも選ぶだけで最後まで進み、問いが 1 回に 1 つで上限を超えないこと、おまかせ・1 つ戻る・ここまででまとめる、直した要件がそのまま Issue に入ること、リポジトリを後回しにできることを確認する。最後の行が `OK 0 errors []` なら通っている。末尾にディレクトリを足すと、写しをそこへ書く。
