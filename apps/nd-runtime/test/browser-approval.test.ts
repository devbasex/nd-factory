import { describe, expect, it } from "vitest";
import { browserApprovalOf, readBrowserApproval } from "../src/browser-approval.ts";

const NOW = Date.parse("2026-01-02T00:10:00.000Z");
const OUTPUT = "! First copy your one-time code: AB12-CD34\nOpen this URL to continue in your browser: https://github.com/login/device\n";
// コンテナの中で読んだ記録の 1 つ（プログラム・始まってからの秒・引数・出力の末尾）
const record = (args: string, output = OUTPUT, age = 60, program = "gh") => `\u001e${program}\u001f${age}\u001f${args}\u001f${output}`;

describe("ブラウザーでの承認を待つコマンド", () => {
  it("待っているコマンドの名前・URL・コードと、始まった時刻と、そこから 15 分の期限を返す。引数の値は載せない", () => {
    expect(browserApprovalOf(record("gh auth refresh -h github.com -s project "), NOW)).toEqual({
      command: "gh auth refresh",
      url: "https://github.com/login/device",
      code: "AB12-CD34",
      expires_at: "2026-01-02T00:24:00.000Z",
      since: "2026-01-02T00:09:00.000Z",
    });
  });

  it("期限の切れたもの・コードがまだ出ていないもの・承認を待たないコマンドは飛ばし、待っているものを返す", () => {
    expect(browserApprovalOf(record("gh auth refresh", OUTPUT, 900), NOW)).toBeNull();
    expect(browserApprovalOf(record("gh auth refresh", "確かめています"), NOW)).toBeNull();
    expect(browserApprovalOf(record("gh pr list"), NOW)).toBeNull();
    expect(browserApprovalOf("", NOW)).toBeNull();
    expect(browserApprovalOf(`${record("gh pr list")}${record("gh auth login")}`, NOW)?.command).toBe("gh auth login");
  });

  it("相手のサービスの決まった URL でなければ載せない", () => {
    expect(browserApprovalOf(record("gh auth login", OUTPUT.replace("github.com", "github.example")), NOW)).toBeNull();
  });

  it("コンテナの中を読めなければ、待っていないとする", async () => {
    expect(await readBrowserApproval(async () => ({ code: 0, stdout: record("gh auth login"), stderr: "" }), NOW)).not.toBeNull();
    expect(await readBrowserApproval(async () => ({ code: 1, stdout: record("gh auth login"), stderr: "" }), NOW)).toBeNull();
    expect(await readBrowserApproval(async () => Promise.reject(new Error("ETIMEDOUT")), NOW)).toBeNull();
  });
});
