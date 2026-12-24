import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";

// ハートビートで知らされた、PC の認証情報を探す依頼を受け取り、決めた場所の候補を返す（docs/nd-factory/secret-transfer.md の「全体の流れ」）。
// 返すのは名前・種類・場所・大きさ・推す扱いだけで、値はサーバーにもログにも出さない（T1・T2）

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const SCAN = "scn_01890a5d-ac96-774b-bcce-0000000000a1";
// 作り物の値。どこにも出てはならない
const VALUES = ["example-token-value-0001", "example-adc-refresh-0002"];

describe("runCommand: PC の認証情報の候補", () => {
  it("依頼を受け取り、決めた場所の候補を返す。値はサーバーへの要求にもログにも無く、決めた場所の外のファイルは候補に出ない", async () => {
    h = await createHarness();
    const { server, fake, io } = h;
    await writeFile(join(fake.home, ".zshrc"), `export ACME_API_TOKEN=${VALUES[0]}\nexport EDITOR=vim\n`);
    await mkdir(join(fake.home, ".config", "gcloud"), { recursive: true });
    await writeFile(join(fake.home, ".config", "gcloud", "application_default_credentials.json"), JSON.stringify({ type: "authorized_user", refresh_token: VALUES[1] }));
    // 決めた一覧の外（T4）
    await writeFile(join(fake.home, "acme-secrets.env"), "export ACME_OUTSIDE_TOKEN=example-outside-0003\n");
    server.secretScans = [SCAN];

    h.start();
    await h.runUntil(() => server.secretScanResults.length > 0);

    const [request] = server.secretScanResults;
    expect(request?.scans.map((scan) => scan.scan_id)).toEqual([SCAN]);
    const candidates = request?.scans[0]?.candidates ?? [];
    expect(candidates.map((c) => [c.name, c.location, c.advice])).toEqual([
      ["ACME_API_TOKEN", "~/.zshrc", "copy"],
      ["EDITOR", "~/.zshrc", "unneeded"],
      ["GOOGLE_APPLICATION_CREDENTIALS", "~/.config/gcloud/application_default_credentials.json", "copy"],
    ]);
    const sent = JSON.stringify([server.secretScanResults, io.err, io.out]);
    for (const value of [...VALUES, "example-outside-0003", "ACME_OUTSIDE_TOKEN"]) expect(sent).not.toContain(value);
    // 返し終えた依頼は、もう受け取りに行かない
    await h.runFor(120_000, 10_000);
    expect(server.secretScanResults).toHaveLength(1);
  });
});
