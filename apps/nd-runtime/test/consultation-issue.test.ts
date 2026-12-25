import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { MVV_PREREQUISITE } from "@nd-factory/contracts/rows/local";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handedUrls } from "../src/session-containers.ts";

// 既存のプロジェクトへ伝える（session.sh の consult-issue）を、偽の gh で打つ。偽の gh は、公開の範囲を答え、作る Issue の要求の本体を 1 つずつ残して URL を返す

const SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));
const REPO = "acme/web";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-consult-issue-"));
  await mkdir(join(root, "bin"));
  await mkdir(join(root, "made"));
  await writeFile(join(root, "visibility"), "private\n");
  // 作るたびに番号を 1 つ進める。fail-at に番号を書くと、その番号で 422 を返す
  await writeFile(
    join(root, "bin", "gh"),
    `#!/bin/bash
case "$*" in
  *--method\\ POST*)
    n=$(( $(ls "${root}/made" | wc -l) + 41 ))
    if [ -f "${root}/fail-at" ] && [ "$(cat "${root}/fail-at")" = "$n" ]; then echo "HTTP 422: Validation Failed" >&2; exit 1; fi
    cat > "${root}/made/$n.json"
    echo "https://github.com/${REPO}/issues/$n" ;;
  "api user "*) [ -f "${root}/no-user" ] && { echo "HTTP 403" >&2; exit 1; }; echo '{"assignees":["acme-dev"]}' ;;
  *visibility*) cat "${root}/visibility" ;;
esac
`,
    { mode: 0o755 },
  );
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const issue = (texts: object, visibility = "private") => {
  const ran = spawnSync("bash", [SCRIPT, "consult-issue", REPO, visibility], { input: JSON.stringify(texts), env: { PATH: `${join(root, "bin")}:${env["PATH"] ?? ""}`, HOME: root, ND_WORK: join(root, "no-work") }, encoding: "utf8" });
  return { code: ran.status, out: ran.stdout };
};
const made = async () => await Promise.all((await readdir(join(root, "made"))).sort().map(async (name) => JSON.parse(await readFile(join(root, "made", name), "utf8")) as { title: string; body: string; assignees?: string[] }));
const MINE = { assignees: ["acme-dev"] };

const TEXT = { title: "請求の問い合わせの返事を下書きする", body: "返事の下書きを AI が作り、担当者が送る。\n- 引用 `x` と \"y\" と $HOME と {mvv}\n" };

describe("consult-issue", () => {
  it("読んだ題と本文を、1 文字も変えずに、本人を担当者にした Issue にする（#2235）", async () => {
    const { code, out } = issue({ issues: [TEXT, { title: "2 つ目", body: "b" }], mvv: null });
    expect(code).toBe(0);
    expect(handedUrls(out)).toEqual([`https://github.com/${REPO}/issues/41`, `https://github.com/${REPO}/issues/42`]);
    expect(await made()).toEqual([{ ...TEXT, ...MINE }, { title: "2 つ目", body: "b", ...MINE }]);
  });

  it("本人の名前を読めなければ、担当者を付けずに作る（#2235）", async () => {
    await writeFile(join(root, "no-user"), "");
    expect(issue({ issues: [TEXT], mvv: null }).code).toBe(0);
    expect(await made()).toEqual([TEXT]);
  });

  it("方針の見直しを先に作り、ほかの本文の前提の行の番号だけを替える", async () => {
    const mvv = { title: "方針の見直し", body: "Value を足す。" };
    const { code, out } = issue({ issues: [{ ...TEXT, body: `${TEXT.body}${MVV_PREREQUISITE}` }], mvv });
    expect(code).toBe(0);
    expect(handedUrls(out)).toHaveLength(2);
    expect(await made()).toEqual([{ ...mvv, ...MINE }, { ...TEXT, body: `${TEXT.body}${MVV_PREREQUISITE.replace("{mvv_issue}", "41")}`, ...MINE }]);
  });

  it.each([
    ["private と読んだのに公開になっていた", "public\n", "private"],
    ["private と読んだのに組織の内部への公開になっていた", "internal\n", "private"],
    ["公開と読んだのに private になっていた", "private\n", "public"],
  ])("%sら、何も作らずに 21 で止まる", async (_what, now, read) => {
    await writeFile(join(root, "visibility"), now);
    expect(issue({ issues: [TEXT], mvv: null }, read).code).toBe(21);
    expect(await made()).toEqual([]);
  });

  it("途中で断られたら、作ったものを出して止まり、残りを作らない", async () => {
    await writeFile(join(root, "fail-at"), "42");
    const { code, out } = issue({ issues: [TEXT, { title: "2 つ目", body: "b" }, { title: "3 つ目", body: "c" }], mvv: null });
    expect(code).toBe(1);
    expect(handedUrls(out)).toEqual([`https://github.com/${REPO}/issues/41`]);
    expect(await made()).toHaveLength(1);
  });
});

describe("handedUrls", () => {
  it("GitHub の Issue の URL だけを拾う", () => {
    expect(handedUrls("issue: https://github.com/acme/web/issues/1\nissue: http://example.com/x\nnoise\nissue: https://github.com/acme/web/issues/2\n")).toEqual(["https://github.com/acme/web/issues/1", "https://github.com/acme/web/issues/2"]);
  });
});
