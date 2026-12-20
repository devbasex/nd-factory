import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SECRET_VALUE_MAX_BYTES } from "@nd-factory/contracts/rows/secrets";
import { loginShellReader, readTransferValues, type ShellReader } from "../src/secret-read.ts";

// PC から転送で、確定した候補の値だけを読む（docs/nd-factory/secret-transfer.md の「値の届け方」の環境変数の値の読み方）。値は作り物だけを使う

let home: string;
const put = async (path: string, body: string): Promise<void> => {
  await mkdir(dirname(join(home, path)), { recursive: true });
  await writeFile(join(home, path), body);
};
const entry = (index: number, kind: "env" | "file", location: string, source_name: string | null) => ({ index, kind, location, source_name });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "nd-runtime-secret-read-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("loginShellReader", () => {
  it("ログインのシェルを 1 回起こし、評価して決まる値も読む。設定が標準出力へ書いた文は値に混ざらず、無い名前は読めない", async () => {
    await put(".bash_profile", ['echo "acme の設定を読みました"', "export ACME_API_TOKEN=$(printf 'example-%s' evaluated-0001)", "export ACME_MULTI_TOKEN='example-line-1\nexample-line-2'", "export ACME_OTHER_TOKEN=example-not-asked"].join("\n"));
    const read = loginShellReader("/bin/bash", home);
    const values = await read(["ACME_API_TOKEN", "ACME_MULTI_TOKEN", "ACME_MISSING_TOKEN", "bad; touch x"]);
    expect([...values]).toEqual([
      ["ACME_API_TOKEN", "example-evaluated-0001"],
      ["ACME_MULTI_TOKEN", "example-line-1\nexample-line-2"],
    ]);
  });

  it("10 秒で打ち切り、何も読めなかったものとする", async () => {
    await put(".bash_profile", "sleep 5\nexport ACME_API_TOKEN=example-late\n");
    const values = await loginShellReader("/bin/bash", home, 200)(["ACME_API_TOKEN"]);
    expect([...values]).toEqual([]);
  });
});

describe("readTransferValues", () => {
  it("確定した候補だけを読む。環境変数はシェルでまとめて読み、読めなければ行のそのままの値だけを使い、ファイルは中身を読む", async () => {
    await put(".zshrc", ["export ACME_PLAIN_TOKEN=example-plain-0002", 'export ACME_QUOTED_TOKEN="example-quoted-0003"', 'export ACME_EVAL_TOKEN="$(op read op://acme/token)"', "export ACME_NOT_ASKED=example-not-asked"].join("\n"));
    await put(".aws/config", "[profile acme]\nsso_region = us-west-2\n");
    await put(".kube/config", "x".repeat(SECRET_VALUE_MAX_BYTES + 1));
    const asked: string[][] = [];
    const shell: ShellReader = async (names) => {
      asked.push([...names]);
      return new Map([["ACME_SHELL_TOKEN", "example-shell-0001"]]);
    };
    const values = await readTransferValues(
      home,
      [
        entry(0, "env", "~/.zshrc", "ACME_SHELL_TOKEN"),
        entry(1, "env", "~/.zshrc", "ACME_PLAIN_TOKEN"),
        entry(2, "env", "~/.zshrc", "ACME_QUOTED_TOKEN"),
        entry(3, "env", "~/.zshrc", "ACME_EVAL_TOKEN"),
        entry(4, "file", "~/.aws/config", "AWS_CONFIG_FILE"),
        entry(5, "file", "~/.kube/config", "KUBECONFIG"),
        entry(6, "file", "~/.npmrc", "NPM_CONFIG_USERCONFIG"),
      ],
      shell,
    );
    // シェルは 1 回だけ、確定した名前だけで起こす
    expect(asked).toEqual([["ACME_SHELL_TOKEN", "ACME_PLAIN_TOKEN", "ACME_QUOTED_TOKEN", "ACME_EVAL_TOKEN"]]);
    expect(values).toEqual([
      { index: 0, value: "example-shell-0001" },
      { index: 1, value: "example-plain-0002" },
      { index: 2, value: "example-quoted-0003" },
      // 評価しないと決まらない値は推測して送らない
      { index: 3, problem: "unreadable" },
      { index: 4, value: "[profile acme]\nsso_region = us-west-2\n" },
      { index: 5, problem: "value_too_long" },
      { index: 6, problem: "unreadable" },
    ]);
    expect(JSON.stringify(values)).not.toContain("example-not-asked");
  });

  it("確定にファイルしか無ければ、シェルを起こさない", async () => {
    await put(".npmrc", "registry=https://registry.example.com/\n");
    let called = false;
    const values = await readTransferValues(home, [entry(0, "file", "~/.npmrc", "NPM_CONFIG_USERCONFIG")], async () => {
      called = true;
      return new Map();
    });
    expect([called, values]).toEqual([false, [{ index: 0, value: "registry=https://registry.example.com/\n" }]]);
  });
});
