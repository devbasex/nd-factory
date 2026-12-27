import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ND_CONFIG,
  DEFAULT_CONFIG,
  TIMEOUT,
  tempDir,
  fakeWord,
  scan,
  UNSEARCHED_MESSAGE,
  HISTORY_MESSAGE,
  listOutput,
  tokenLine,
  treeOf,
  addedAndRemoved,
  gitScan,
  places,
  extendConfig,
  type ScanResult,
} from "./support/leak-scan.ts";

// アーカイブと圧縮ファイルの結合テスト（tools/checks/leak-scan.sh）。
// 漏れの検査の結合テスト（tools/test/leak-scan*.integration.test.ts）のうち、アーカイブと圧縮ファイルの `describe` を持つ。
// gitleaks の実行ファイルを PATH から起こす（support/leak-scan.ts の beforeAll が確かめる）。
// アーカイブは python3 で実行の時に作る。当てる値はすべて実行の時に生成した架空の値で、ソースには組み立ての手順だけを書く

/** 作業ディレクトリ dir で python3 のコードを打つ（アーカイブを作る） */
function python(dir: string, code: string, input: string): void {
  const result = spawnSync("python3", ["-I", "-c", code], { cwd: dir, input, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
}

/** 中身を JSON で受けて、形ごとのアーカイブを作るコード */
const MAKE_ARCHIVES = `
import bz2, gzip, io, json, lzma, sys, tarfile, zipfile
spec = json.load(sys.stdin)
secret = spec["secret"].encode()

def zipped(members, method=zipfile.ZIP_DEFLATED):
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", method) as z:
        for name, body in members:
            z.writestr(name, body)
    return out.getvalue()

def tarred(members, fmt=tarfile.PAX_FORMAT):
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w", format=fmt) as t:
        for name, body in members:
            info = tarfile.TarInfo(name)
            info.size = len(body)
            t.addfile(info, io.BytesIO(body))
    return out.getvalue()

body = secret * 3
inner = zipped([("deep.txt", body)])
prefix = {"sh": b"#!/bin/sh\\nexit 0\\n", "elf": b"\\x7fELF\\x02\\x01\\x01\\x00" + bytes(64)}
files = {}
for kind in spec["kinds"]:
    if kind == "good":
        files["a.zip"] = zipped([("app.env", body), ("a.bin", body), ("lib.so", b"\\x7fELF\\x02\\x01\\x01\\x00\\n" + body)])
        files["conf/app.env.gz"] = gzip.compress(body)
        files["b.tar.gz"] = gzip.compress(tarred([("dir/t.txt", body)]))
        files["nest.zip"] = zipped([("in.zip", inner)])
        files["renamed.dat"] = zipped([("d.txt", body)])
        files["x.bz2"] = bz2.compress(body)
        files["y.xz"] = lzma.compress(body)
        files["sfx-sh.run"] = prefix["sh"] + zipped([("s.txt", body)])
        files["sfx-elf.run"] = prefix["elf"] + zipped([("e.txt", body)])
        v7 = tarred([("old.txt", body)], tarfile.USTAR_FORMAT)
        header = bytearray(v7[:512])
        header[257:265] = bytes(8)
        header[148:156] = b" " * 8
        header[148:156] = ("%06o\\0 " % sum(header)).encode()
        files["v7.tar"] = bytes(header) + v7[512:]
        files["v7.tar.gz"] = gzip.compress(files["v7.tar"])
    elif kind == "clean":
        files["clean.zip"] = zipped([("a.txt", b"hello\\n"), ("empty", b""), ("sub/", b"")])
        out = io.BytesIO()
        with tarfile.open(fileobj=out, mode="w") as t:
            root = tarfile.TarInfo("./")
            root.type = tarfile.DIRTYPE
            t.addfile(root)
        files["clean.tar"] = out.getvalue()
        files["notes.zip"] = b"just text\\n"
        files["notes.br"] = b"just text\\n"
    elif kind == "names":
        files["names.zip"] = zipped([('q"b\\\\s.txt', body), ("sp ace.txt", body), ("日本.txt", body)])
    elif kind == "dotgit":
        files["dotgit.zip"] = zipped([(".git/config", body), ("m.txt", body)])
    elif kind.startswith("bad:"):
        name = kind[4:]
        z = zipped([("m.txt", body * 20)])
        if name == "cut.zip": data = z[:len(z) // 2]
        elif name == "cut.gz": data = gzip.compress(body * 20)[:40]
        elif name == "broken.zip":
            data = bytearray(z)
            for i in range(40, 60): data[i] ^= 0xFF
            data = bytes(data)
        elif name == "encrypted.zip":
            data = bytearray(z)
            data[6] |= 1
            data[data.index(b"PK\\x01\\x02") + 8] |= 1
            data = bytes(data)
        elif name == "a.7z": data = b"7z\\xbc\\xaf\\x27\\x1c" + bytes(40)
        elif name in ("method.zip", "method-sfx.run"):
            data = bytearray(z)
            data[8] = 6
            data[data.index(b"PK\\x01\\x02") + 10] = 6
            data = bytes(data)
            if name == "method-sfx.run": data = prefix["sh"] + data[:data.index(b"PK\\x01\\x02")]
        elif name == "sfx-sh-cut.run": data = prefix["sh"] + z[:z.index(b"PK\\x01\\x02")]
        elif name == "sfx-elf-cut.run": data = prefix["elf"] + z[:z.index(b"PK\\x01\\x02")]
        elif name == "sfx-boundary.run": data = b"#" * ((1 << 20) - 10) + z[:z.index(b"PK\\x01\\x02")]
        elif name == "deep.zip":
            data = inner
            for i in range(6): data = zipped([("n%d.zip" % i, data)])
        elif name == "data.br": data = b"\\x0b\\x02\\x80\\x00\\xff"
        elif name == "dotdot.zip": data = zipped([("../m.txt", body)])
        elif name == "v7-cut.tar.gz":
            t = bytearray(tarred([("old.txt", body * 100)], tarfile.USTAR_FORMAT)[:1024])
            t[257:265] = bytes(8)
            t[148:156] = b" " * 8
            t[148:156] = ("%06o\\0 " % sum(t[:512])).encode()
            data = gzip.compress(bytes(t))
        else: raise SystemExit("unknown " + name)
        files[name] = data
    elif kind == "limit-one":
        files["one.zip"] = zipped([("m", b"a" * 5000)])
    elif kind == "limit-sum":
        files["sum.zip"] = zipped([("m1", b"a" * 3000), ("m2", b"b" * 3000)])
    elif kind in ("limit-pax", "limit-gnu"):
        out = io.BytesIO()
        fmt = tarfile.PAX_FORMAT if kind == "limit-pax" else tarfile.GNU_FORMAT
        with tarfile.open(fileobj=out, mode="w", format=fmt) as t:
            info = tarfile.TarInfo("n" * 20000 if kind == "limit-gnu" else "e")
            if kind == "limit-pax": info.pax_headers = {"comment": "c" * 20000}
            t.addfile(info)
        files[kind + ".tar"] = out.getvalue()
import os
for name, data in files.items():
    os.makedirs(os.path.dirname(name) or ".", exist_ok=True)
    open(name, "wb").write(data)
`;

/** python で作ったアーカイブを、名前と中身の組で返す */
function archives(kinds: string[], secret = tokenLine()): Record<string, Buffer> {
  const dir = tempDir("leak-archives-");
  python(dir, MAKE_ARCHIVES, JSON.stringify({ kinds, secret }));
  const { files } = listOutput(dir);
  return Object.fromEntries(files.map((name) => [name, readFileSync(join(dir, name))]));
}

describe("アーカイブと圧縮ファイル（#98 の 4・決定 8）", () => {
  const goodPaths = [
    "a.zip!a.bin",
    "a.zip!app.env",
    "a.zip!lib.so",
    "b.tar.gz!b.tar!dir/t.txt",
    "conf/app.env.gz!app.env",
    "nest.zip!in.zip!deep.txt",
    "renamed.dat!d.txt",
    "sfx-elf.run!e.txt",
    "sfx-sh.run!s.txt",
    "v7.tar!old.txt",
    "v7.tar.gz!v7.tar!old.txt",
    "x.bz2!x",
    "y.xz!y",
  ];

  it("圧縮した秘密が、木と履歴で <アーカイブ>!<中のパス> で当たる", () => {
    const files = archives(["good"]);
    const inside = (result: ScanResult) => [...new Set(result.findings.map((f) => f.File).filter((f) => f.includes("!")))].sort();
    const tree = scan(treeOf(files), ["dir", DEFAULT_CONFIG]);
    expect(tree.status).toBe(1);
    expect(inside(tree)).toEqual(goodPaths);
    const { root, base } = addedAndRemoved(files);
    const history = gitScan(root, DEFAULT_CONFIG, base);
    expect(history.status).toBe(1);
    expect(history.output).not.toContain(HISTORY_MESSAGE);
    expect(inside(history)).toEqual(goodPaths);
  }, TIMEOUT);

  it("ルート直下のメンバーに、ファイル名を条件にする規則が当たる", () => {
    const secret = tokenLine();
    const config = extendConfig(ND_CONFIG, `[[rules]]\nid = "nd-test-env"\ndescription = "env"\npath = '''(^|/)app\\.env$'''\nregex = '''token'''\n`);
    const files = { "a.zip": archives(["good"], secret)["a.zip"] ?? Buffer.alloc(0) };
    expect(scan(treeOf(files), ["dir", config]).findings.map((f) => f.File)).toContain("a.zip!app.env");
    const { root, base } = addedAndRemoved(files);
    expect(gitScan(root, config, base).findings.map((f) => f.File)).toContain("a.zip!app.env");
  }, TIMEOUT);

  it("引用符・逆斜線・空白・日本語の名前のメンバーが、木と履歴で元の名前のまま当たる", () => {
    const files = archives(["names"]);
    const expected = ['names.zip!q"b\\s.txt', "names.zip!sp ace.txt", "names.zip!日本.txt"];
    const { root, base } = addedAndRemoved(files);
    for (const result of [scan(treeOf(files), ["dir", DEFAULT_CONFIG]), gitScan(root, DEFAULT_CONFIG, base)]) {
      expect([...new Set(result.findings.map((f) => f.File))].sort()).toEqual(expected);
      expect(result.output).not.toContain(HISTORY_MESSAGE);
    }
  }, TIMEOUT);

  it("Git の木に置けない名前のメンバーがあると失敗の行を出し、ほかのメンバーの当たりは残す", () => {
    const { root, base } = addedAndRemoved(archives(["dotgit"]));
    const result = gitScan(root, DEFAULT_CONFIG, base);
    expect(result.status).toBe(1);
    expect(result.output).toContain(HISTORY_MESSAGE);
    expect(result.findings.map((f) => f.File)).toContain("dotgit.zip!m.txt");
  }, TIMEOUT);

  it("秘密の無いアーカイブと、名前だけがアーカイブのテキストは、木と履歴で 0", () => {
    const files = archives(["clean"]);
    expect(scan(treeOf(files), ["dir", DEFAULT_CONFIG]).output).not.toContain("leak-scan:");
    const { root, base } = addedAndRemoved(files);
    const result = gitScan(root, DEFAULT_CONFIG, base);
    expect(result.output).not.toContain("leak-scan:");
    expect(result.status).toBe(0);
    const secret = tokenLine();
    expect(places(scan(treeOf({ "notes.zip": secret, "notes.br": secret }), ["dir", DEFAULT_CONFIG]))).toEqual([
      ["github-pat", "notes.br", 1],
      ["github-pat", "notes.zip", 1],
    ]);
  }, TIMEOUT);

  it.each([
    "cut.zip",
    "cut.gz",
    "broken.zip",
    "encrypted.zip",
    "a.7z",
    "method.zip",
    "method-sfx.run",
    "sfx-sh-cut.run",
    "sfx-elf-cut.run",
    "sfx-boundary.run",
    "deep.zip",
    "data.br",
    "dotdot.zip",
    "v7-cut.tar.gz",
  ])("展開できない %s は、当たりが無くても木と履歴で固定の行で 1", (name) => {
    // 秘密は秘密の形でない値にする（当たりが無くても失敗することを確かめる）
    const files = archives([`bad:${name}`], `plain ${fakeWord()}\n`);
    const tree = scan(treeOf(files), ["dir", ND_CONFIG], { paths: false });
    expect(tree.status).toBe(1);
    expect(tree.findings).toEqual([]);
    expect(tree.output).toContain(UNSEARCHED_MESSAGE);
    expect(tree.output).not.toContain(name);
    const { root, base } = addedAndRemoved(files);
    const history = gitScan(root, ND_CONFIG, base, { paths: false });
    expect(history.status).toBe(1);
    expect(history.findings).toEqual([]);
    expect(history.output).toContain(HISTORY_MESSAGE);
  }, TIMEOUT);

  it.each(["limit-one", "limit-sum", "limit-pax", "limit-gnu"])("展開の上限を超える %s は、木と履歴で 1", (kind) => {
    const files = archives([kind]);
    const env = { ...process.env, LEAK_SCAN_EXPAND_LIMIT: "4000" };
    expect(scan(treeOf(files), ["dir", ND_CONFIG]).status).toBe(0);
    const tree = scan(treeOf(files), ["dir", ND_CONFIG], { env });
    expect(tree.status).toBe(1);
    expect(tree.output).toContain(UNSEARCHED_MESSAGE);
    const { root, base } = addedAndRemoved(files);
    const history = gitScan(root, ND_CONFIG, base, { env });
    expect(history.status).toBe(1);
    expect(history.output).toContain(HISTORY_MESSAGE);
  }, TIMEOUT);
});
