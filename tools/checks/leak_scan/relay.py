"""git の中継（#98 の決定 2・3）。`git log -p` の出力の各ファイルの末尾に目印の行を足す。

gitleaks が起こす別のプロセスで、ほかのモジュールを読み込まない。状態は環境変数 LEAK_SCAN_RELAY の指す JSON で受ける。
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from typing import BinaryIO

_HUNK = re.compile(rb"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")
_COMMIT = re.compile(rb"^commit ([0-9a-f]{40,64})(?: \(from ([0-9a-f]{40,64})\))?")
_AUTHOR = re.compile(rb"^Author: .*<(\d+)@leak-scan\.invalid>$")
_ESCAPES = {b"a": 7, b"b": 8, b"f": 12, b"n": 10, b"r": 13, b"t": 9, b"v": 11, b'"': 34, b"\\": 92}


class RelayError(Exception):
    pass


def _unquote(raw: bytes) -> bytes:
    """Git の引用の形（"…" と \\ の並び）を戻す。引用でなければ、空白を含む名前に付くタブを外す。"""
    raw = raw.rstrip(b"\n").removesuffix(b"\t")
    if not (len(raw) >= 2 and raw.startswith(b'"') and raw.endswith(b'"')):
        return raw

    def one(match: re.Match[bytes]) -> bytes:
        code = match.group(1)
        if len(code) == 3:
            return bytes([int(code, 8)])
        if code not in _ESCAPES:
            raise RelayError("読めない引用")
        return bytes([_ESCAPES[code]])

    return re.sub(rb"\\([0-7]{3}|.)", one, raw[1:-1])


def _side(line: bytes, prefix: bytes) -> str | None:
    """`--- ` と `+++ ` の行のパス。/dev/null は None。"""
    path = _unquote(line[4:])
    if path == b"/dev/null":
        return None
    if not path.startswith(prefix):
        raise RelayError("読めない見出し")
    return path[len(prefix) :].decode("utf-8", "surrogateescape")


class _File:
    def __init__(self, first: bytes) -> None:
        self.header = [first]  # パスが分かるまで持つ
        self.deciding = True
        self.excluded = False
        self.new_path: str | None = None
        self.old_end = 0
        self.new_end = 0
        self.has_hunk = False

    def exclude_if_match(self, path: str | None, exclude: str) -> None:
        """片側のパスが除くパスなら、このファイルを除く。一度除いたら戻さない。"""
        self.excluded = self.excluded or (bool(exclude) and path == exclude)


class _Rewriter:
    """出力を 1 行ずつ受ける。hunk の中・写しの commit の見出し・そのほかの、どこを読んでいるかを持つ。"""

    def __init__(self, sink: BinaryIO, listed: BinaryIO | None, state: dict) -> None:
        self.sink = sink
        self.listed = listed
        self.marker = state["marker_prefix"]
        self.exclude = state.get("exclude") or ""
        self.rewrite = state.get("rewrite")  # 写しの探しでだけ持つ（番号 → 元のコミット）
        self.commit, self.parent = "", "none"
        self.current: _File | None = None
        self.old_left = self.new_left = 0
        self.held: list[bytes] = []  # 写しの探しで、Author の行を読むまで持つ commit の行

    def feed(self, line: bytes) -> None:
        if not line.endswith(b"\n"):
            raise RelayError("途中で切れた出力")
        if self._in_hunk():
            self._hunk_line(line)
        elif self.held:
            self._held_line(line)
        elif line.startswith(b"@@ "):
            self._start_hunk(line)
        elif line.startswith(b"diff --git "):
            self._finish_file()
            self.current = _File(line)
        elif line.startswith(b"commit "):
            self._start_commit(line)
        elif line == b"\n":
            self._finish_file()
            self.sink.write(line)
        elif self.current is not None:
            self._file_line(self.current, line)
        else:
            self.sink.write(line)

    def close(self) -> None:
        """出力の終わり。"""
        if self._in_hunk() or self.held:
            raise RelayError("途中で切れた出力")
        self._finish_file()

    def _in_hunk(self) -> bool:
        return self.old_left > 0 or self.new_left > 0

    def _hunk_line(self, line: bytes) -> None:
        head = line[:1]
        if head not in (b" ", b"-", b"+", b"\\"):
            raise RelayError("hunk の行の数が合わない")
        self.old_left -= head in (b" ", b"-")
        self.new_left -= head in (b" ", b"+")
        if self.old_left < 0 or self.new_left < 0:
            raise RelayError("hunk の行の数が合わない")
        self._emit(line)

    def _held_line(self, line: bytes) -> None:
        self.held.append(line)
        if not line.startswith(b"Author:"):
            return
        found = _AUTHOR.match(line.rstrip(b"\n"))
        if found is None:
            raise RelayError("写しの番号を引けない")
        original = self.rewrite.get(found.group(1).decode())
        if original:
            self.held[0] = b"commit " + original.encode() + b"\n"
            self.commit = original
        self.sink.writelines(self.held)
        self.held = []

    def _start_hunk(self, line: bytes) -> None:
        hunk = _HUNK.match(line)
        if hunk is None or self.current is None:
            raise RelayError("読めない hunk の見出し")
        self.old_left, old_end = _span(hunk.group(1), hunk.group(2))
        self.new_left, new_end = _span(hunk.group(3), hunk.group(4))
        if self.current.deciding:
            self._settle(self.current)
        self.current.has_hunk = True
        self.current.old_end, self.current.new_end = old_end, new_end
        self._emit(line)

    def _start_commit(self, line: bytes) -> None:
        self._finish_file()
        found = _COMMIT.match(line)
        if found is None:
            raise RelayError("読めない commit の行")
        self.commit = found.group(1).decode()
        self.parent = found.group(2).decode() if found.group(2) else "none"
        if self.rewrite is None:
            self.sink.write(line)
        else:
            self.held = [line]

    def _file_line(self, current: _File, line: bytes) -> None:
        """ファイルの見出しの行と、hunk の後の行。"""
        if line.startswith(b"--- "):
            current.exclude_if_match(_side(line, b"a/"), self.exclude)
        elif line.startswith(b"+++ "):
            current.new_path = _side(line, b"b/")
            current.exclude_if_match(current.new_path, self.exclude)
            self._emit(line)
            self._settle(current)
            return
        elif line[:1] in (b"+", b"-", b" ") and current.has_hunk:
            raise RelayError("hunk の行の数が合わない")
        self._emit(line)

    def _emit(self, line: bytes) -> None:
        if self.current is None:
            self.sink.write(line)
        elif self.current.deciding:
            self.current.header.append(line)
        elif not self.current.excluded:
            self.sink.write(line)

    def _settle(self, current: _File) -> None:
        current.deciding = False
        if not current.excluded:
            self.sink.writelines(current.header)
        current.header = []

    def _finish_file(self) -> None:
        current, self.current = self.current, None
        if current is None:
            return
        if current.deciding:
            self._settle(current)
        if current.has_hunk and current.new_path is not None and not current.excluded:
            self.sink.write(f"@@ -{current.old_end},0 +{current.new_end + 1},1 @@\n+{self.marker}-{self.parent}-end\n".encode())
            if self.listed is not None:
                self.listed.write(json.dumps([self.commit, self.parent, current.new_path]).encode() + b"\n")


def _span(start: bytes, count: bytes | None) -> tuple[int, int]:
    """hunk の見出しの片側の、行の数と最後の行の番号。"""
    lines = 1 if count is None else int(count)
    return lines, int(start) + lines - 1 if lines else int(start)


def rewrite_log(source: BinaryIO, sink: BinaryIO, state: dict) -> None:
    """目印の hunk を足し、除くファイルを落とし、写しの探しでは commit の行を元のコミットに書き換える。"""
    listed = open(state["listed"], "ab") if state.get("listed") else None
    rewriter = _Rewriter(sink, listed, state)
    try:
        for line in iter(source.readline, b""):
            rewriter.feed(line)
        rewriter.close()
    finally:
        if listed is not None:
            listed.close()
        sink.flush()


def main(argv: list[str]) -> int:
    with open(os.environ["LEAK_SCAN_RELAY"], encoding="utf-8") as stream:
        state = json.load(stream)
    real = state["real_git"]
    if "log" not in argv or "-p" not in argv:
        os.execv(real, [real, *argv])
    at = argv.index("log")
    # 利用者の Git の設定で見出しの形と色が変わらないようにする（color.diff の指定は -c color.ui=false では打ち消せない）
    settings = ["core.quotePath=true", "diff.noprefix=false", "diff.mnemonicPrefix=false", "diff.srcPrefix=a/", "diff.dstPrefix=b/"]
    command = [real, *argv[:at]]
    for setting in settings:
        command += ["-c", setting]
    command += ["log", "--no-color", *argv[at + 1 :]]
    process = subprocess.Popen(command, stdout=subprocess.PIPE)
    assert process.stdout is not None
    try:
        rewrite_log(process.stdout, sys.stdout.buffer, state)
    except RelayError:
        process.kill()
        process.wait()
        return 3
    return process.wait()


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
