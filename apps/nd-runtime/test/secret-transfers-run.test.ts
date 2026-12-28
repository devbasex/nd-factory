import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";

// ハートビートで知らされた転送の確定を受け取り、確定した候補の値だけを読んで送る（docs/nd-factory/secret-transfer.md の「全体の流れ」「値の届け方」）。
// 値は値を受ける要求の本文にだけあり、ログにも、ほかの要求にも出ない（T1・T2）

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const TRANSFER = "stf_01890a5d-ac96-774b-bcce-0000000000b1";
// 作り物の値。値を受ける要求の本文のほかに出てはならない
const VALUES = { token: "example-transfer-token-0001", other: "example-not-confirmed-0002", config: "example-aws-config-0003" };

describe("runCommand: PC の認証情報の転送", () => {
  it("確定を受け取り、確定した候補の値だけを読んで送る。値はほかの要求とログに無い", async () => {
    h = await createHarness();
    const { server, fake, io } = h;
    await writeFile(join(fake.home, ".zshrc"), `export ACME_API_TOKEN=${VALUES.token}\nexport ACME_OTHER_TOKEN=${VALUES.other}\n`);
    await mkdir(join(fake.home, ".aws"), { recursive: true });
    await writeFile(join(fake.home, ".aws", "config"), `[profile acme]\nsso_start_url = https://${VALUES.config}.example.com\n`);
    server.secretTransfers = [
      {
        transfer_id: TRANSFER,
        entries: [
          { index: 0, kind: "env", location: "~/.zshrc", source_name: "ACME_API_TOKEN" },
          { index: 1, kind: "file", location: "~/.aws/config", source_name: "AWS_CONFIG_FILE" },
        ],
      },
    ];
    const asked: string[][] = [];
    h.start({
      secretShell: async (names) => {
        asked.push([...names]);
        return new Map();
      },
    });
    await h.runUntil(() => server.secretDeliveries.length > 0);

    expect(asked).toEqual([["ACME_API_TOKEN"]]);
    expect(server.secretDeliveries).toEqual([
      {
        transfer_id: TRANSFER,
        values: [
          { index: 0, value: VALUES.token },
          { index: 1, value: `[profile acme]\nsso_start_url = https://${VALUES.config}.example.com\n` },
        ],
      },
    ]);
    const elsewhere = JSON.stringify([server.heartbeats, io.err, io.out]);
    for (const value of Object.values(VALUES)) expect(elsewhere).not.toContain(value);
    expect(JSON.stringify(server.secretDeliveries)).not.toContain(VALUES.other);
    // 送り終えた確定は、もう送らない
    await h.runFor(120_000, 10_000);
    expect(server.secretDeliveries).toHaveLength(1);
  });
});
