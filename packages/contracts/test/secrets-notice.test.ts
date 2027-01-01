import { describe, expect, it } from "vitest";
import { hasNews, readSecretsNotice, secretsNoticeText } from "../src/secrets-notice.ts";

// シークレットを渡した知らせの文。AI に届く文と、フロントが人に見せるものを同じ所で確かめる（#2032）

const token = { name: "ACME_TOKEN", kind: "env", description: "見本の用途", again: false } as const;
const config = { name: "AWS_CONFIG_FILE", kind: "file", again: false } as const;
const USAGE = "次の Bash の呼び出しと、新しいシェル・ターミナルから環境変数として使えます。動いているサーバーとスーパーバイザーは、起動し直すと読みます。";

describe("シークレットを渡した知らせの文", () => {
  it("初めて渡したものの名前を読む。説明が複数行でも、説明の中の文を取り違えない", () => {
    const text = secretsNoticeText([{ ...token, description: "1 行目\n次の行\n`acme` を試す" }, config], []);
    expect(readSecretsNotice(text)).toEqual({ names: ["ACME_TOKEN", "AWS_CONFIG_FILE"], missing: [] });
  });

  it("この部品ができる前に送った文も読める（会話ログに残っている）", () => {
    const text = `このセッションにシークレットが追加されました。値はここに書きません。\n- ACME_TOKEN（環境変数）: 見本の用途\n${USAGE}`;
    expect(readSecretsNotice(text)).toEqual({ names: ["ACME_TOKEN"], missing: [] });
    expect(secretsNoticeText([token], [])).toBe(text);
  });

  it("ツールの名前と何の値かを種類の前に書き、名前も読める。文の中に「（」があっても取り違えない", () => {
    const text = secretsNoticeText([{ ...token, label: "Slack の Bot User OAuth Token" }, { ...config, label: "Google Cloud の ログインの設定ファイル（ADC）" }], []);
    expect(text).toContain("- ACME_TOKEN（Slack の Bot User OAuth Token。環境変数）: 見本の用途\n");
    expect(text).toContain("- AWS_CONFIG_FILE（Google Cloud の ログインの設定ファイル（ADC）。ファイル（環境変数がパスを持つ））\n");
    expect(readSecretsNotice(text)?.names).toEqual(["ACME_TOKEN", "AWS_CONFIG_FILE"]);
  });

  it("渡し直したものは、AI への文には名前・種類・用途を書き、人に見せる名前には入れない", () => {
    const text = secretsNoticeText([{ ...token, again: true }, config], []);
    expect(text).toContain("- ACME_TOKEN（環境変数）: 見本の用途");
    expect(readSecretsNotice(text)?.names).toEqual(["AWS_CONFIG_FILE"]);
    const again = readSecretsNotice(secretsNoticeText([{ ...token, again: true }], []))!;
    expect(hasNews(again)).toBe(false);
  });

  it("入れられなかった CLI は、渡し直しただけでも人に見せる", () => {
    const notice = readSecretsNotice(secretsNoticeText([{ ...config, again: true }], ["aws", "gcloud"]))!;
    expect(notice).toEqual({ names: [], missing: ["aws", "gcloud"] });
    expect(hasNews(notice)).toBe(true);
  });

  it("入れられなかった CLI に、失敗した段と終了コードを添え、読み戻せる。段の分からない CLI は名前だけになる（#3537）", () => {
    const failures = [{ cli: "aws", step: "signature_verify", exit_code: 1 }];
    const text = secretsNoticeText([config], ["aws", "gcloud"], failures);
    expect(text).toContain("`aws`（失敗した段 signature_verify、終了コード 1）・`gcloud` を入れられませんでした。");
    expect(readSecretsNotice(text)).toEqual({ names: ["AWS_CONFIG_FILE"], missing: ["aws", "gcloud"], failures });
  });

  it("上限で切ったときは、残りの数と全部を見る方法を書き、名前と入れられなかった CLI はこれまでどおり読める（#3922）", () => {
    const text = secretsNoticeText([token, { ...config, again: true }], ["aws"], [], 3);
    expect(text).toContain("\nほかに 3 件のシークレットも追加されました。全部の名前と種類は、`nd-settings show` で見られます。\n");
    expect(readSecretsNotice(text)).toEqual({ names: ["ACME_TOKEN"], missing: ["aws"] });
    expect(secretsNoticeText([token], [])).not.toContain("ほかに");
  });

  it("知らせの形でない文は null", () => {
    expect(readSecretsNotice("見本: ほかの文")).toBeNull();
    expect(readSecretsNotice(`見本\n${USAGE}`)).toBeNull();
  });
});
