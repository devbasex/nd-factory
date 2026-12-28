"""探し直す対象を、そのファイルだけを持つ親の無いコミットにして探す（#98 の決定 3・4）。"""

from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import subprocess
import sys
from dataclasses import replace
from pathlib import Path
from typing import Callable, Iterable, Mapping

import gitleaks
from model import MARKER_RULE, ArchiveError, Context, CopyError, Finding, Leaf, Mark, Run, SkipKind, Target

AUTHOR_NAME = "leak-scan"
AUTHOR_DATE = "946684800 +0000"  # 2000-01-01T00:00:00Z
_EMAIL = re.compile(r"^(\d+)@leak-scan\.invalid$")


def install_relay(work: Path, state: dict, env: Mapping[str, str]) -> dict[str, str]:
    """`git` の名前の起動スクリプトを置き、PATH の先頭に足した環境を返す。"""
    real = shutil.which("git", path=env.get("PATH"))
    if real is None:
        raise CopyError("git が無い")
    work.mkdir(parents=True, exist_ok=True)
    state_file = work / "state.json"
    state_file.write_text(json.dumps({**state, "real_git": os.path.abspath(real)}), encoding="utf-8")
    relay = Path(__file__).resolve().parent / "relay.py"
    script = work / "git"
    script.write_text(f'#!/bin/sh\nexec {shlex.quote(sys.executable)} -I -B {shlex.quote(str(relay))} "$@"\n', encoding="utf-8")
    script.chmod(0o755)
    return {**env, "PATH": f"{work}{os.pathsep}{env.get('PATH', '')}", "LEAK_SCAN_RELAY": str(state_file)}


def isolated_env() -> dict[str, str]:
    """呼び出し元の Git の環境変数（GIT_DIR など）と、利用者とシステムの設定を引き継がない環境（決定 3）。"""
    local = subprocess.run(["git", "rev-parse", "--local-env-vars"], capture_output=True, check=True, text=True).stdout.split()
    env = {name: value for name, value in os.environ.items() if name not in local}
    env["GIT_CONFIG_GLOBAL"] = os.devnull
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    return env


def _quoted_path(path: str) -> bytes:
    """fast-import に渡す引用の形のパス。Git の木に置けない名前なら CopyError。"""
    # fast-import は置けない名前で全体を止めるので、渡す前に確かめて、その対象だけの失敗にする
    if "\0" in path or any(part.lower() in ("", ".", "..", ".git") for part in path.split("/")):
        raise CopyError("写しに置けないパス")
    escaped = os.fsencode(path).replace(b"\\", b"\\\\").replace(b'"', b'\\"').replace(b"\n", b"\\n")
    return b'"' + escaped + b'"'


def _is_complete_run(run: Run) -> bool:
    """決定 4 の条件のうち、実行の終了の値・報告・記録で確かめるもの。"""
    return (
        run.status in (0, 1)
        and run.findings is not None
        and not gitleaks.has_warning(run)
        and not gitleaks.has_abort(run)
        and all(gitleaks.classify_skip(line) is SkipKind.IGNORE for line in gitleaks.skip_lines(run))
    )


class CopyRepo:
    """写しのリポジトリ。対象を 1 つの `git fast-import` へ流す。対象ごとに Git を何度も起こさない（#2645）。"""

    def __init__(self, ctx: Context) -> None:
        self.root = ctx.work / "copy"
        self.targets: dict[int, Target] = {}  # 番号 → 対象
        self._marks = ctx.work / "copy-marks"
        self._env: dict[str, str] | None = None
        self._importer: subprocess.Popen[bytes] | None = None
        self._count = 0

    def _start(self) -> subprocess.Popen[bytes]:
        """リポジトリを作り、fast-import を起こす。"""
        try:
            env = isolated_env()
            self.root.mkdir()
        except (OSError, subprocess.CalledProcessError) as error:
            raise CopyError("写しのリポジトリを作れない") from error
        created = subprocess.run(["git", "-C", str(self.root), "init", "-q", "--template="], env=env, capture_output=True)
        if created.returncode != 0:
            self.root.rmdir()
            raise CopyError("git init が失敗した")
        self._env = env
        # 置けるかは _quoted_path が決める。Windows と macOS の別名（git~1 など）は、写しでは探せるので通す
        settings = ["-c", "core.protectNTFS=false", "-c", "core.protectHFS=false"]
        self._importer = subprocess.Popen(
            ["git", "-C", str(self.root), *settings, "fast-import", "--quiet", "--depth=0", f"--export-marks={self._marks}"],
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        return self._importer

    def add(self, target: Target, data: bytes) -> int:
        """対象に番号を振り、そのファイルだけを持つ親の無いコミットを refs/leak-scan/<番号> に作る。作業ツリーに書かない。"""
        path = _quoted_path(target.copy_path)
        importer = self._importer or self._start()
        assert importer.stdin is not None
        self._count += 1
        number = self._count
        message = f"target {number}"
        identity = f"{AUTHOR_NAME} <{number}@leak-scan.invalid> {AUTHOR_DATE}"
        head = (
            f"commit refs/leak-scan/{number}\nmark :{number}\nauthor {identity}\ncommitter {identity}\n"
            f"data {len(message)}\n{message}\nM 100644 inline "
        )
        try:
            importer.stdin.write(b"%s%s\ndata %d\n%s\n" % (head.encode(), path, len(data), data))
        except OSError as error:
            raise CopyError("写しを作れない") from error
        self.targets[number] = target
        return number

    def _finish(self) -> dict[int, str]:
        """流し終えて、番号ごとの写しのコミットを返す。1 つでも作れていなければ CopyError。"""
        assert self._importer is not None and self._importer.stdin is not None
        try:
            self._importer.stdin.close()
            if self._importer.wait() != 0:
                raise CopyError("git fast-import が失敗した")
            marks = [line.split() for line in self._marks.read_text(encoding="ascii").splitlines()]
        except OSError as error:
            raise CopyError("写しを作れない") from error
        commits = {int(mark.removeprefix(":")): commit for mark, commit in marks}
        if commits.keys() != self.targets.keys():
            raise CopyError("写しのコミットがそろわない")
        return commits

    def close(self) -> None:
        """探しに進まずに終わるとき、fast-import を残さない。"""
        if self._importer is not None and self._importer.poll() is None:
            self._importer.kill()
            self._importer.wait()

    def scan(self, ctx: Context, config: Path, mark: Mark) -> tuple[list[tuple[Target | None, Finding]], set[Mark]]:
        """2 回目を打ち、決定 4 の条件 4〜8 を確かめ、当たりを報告のパスと元のコミットに戻す。

        対象と一致しない当たりは、対象を None にしてそのまま返す。変更前の blob の写しの当たりは対象の before で見分ける。
        """
        if not self.targets:
            return [], set()
        commits = self._finish()
        assert self._env is not None
        rewrite = {str(n): t.commit for n, t in self.targets.items() if t.commit and not t.before}
        state = {"marker_prefix": ctx.marker_prefix, "rewrite": rewrite}
        env = install_relay(ctx.work / "relay-2", state, self._env)
        log_opts = f"{gitleaks.GITLEAKS_LOG_OPTS} --all"
        run = gitleaks.run_gitleaks(ctx, "git", self.root, config, "2", log_opts, env)
        found, matched = self._match_findings(run.findings or [], {**commits, **{int(n): commit for n, commit in rewrite.items()}})
        ok = _is_complete_run(run) and matched
        return found, set() if ok else {mark}

    def _match_findings(
        self, findings: Iterable[Finding], expected: Mapping[int, str]
    ) -> tuple[list[tuple[Target | None, Finding]], bool]:
        """当たりを写しの対象に照らす。expected は、番号ごとの、報告に出るはずのコミット。

        返す真偽値は、すべての当たりが対象と一致し、すべての対象に目印の当たりがあるときだけ真。
        """
        ok = True
        found: list[tuple[Target | None, Finding]] = []
        marked: set[int] = set()
        for finding in findings:
            email = _EMAIL.match(finding.email)
            number = int(email.group(1)) if email else 0
            target = self.targets.get(number)
            if target is None or finding.file != target.copy_path or finding.commit != expected[number]:
                ok = False
                if finding.rule_id != MARKER_RULE:
                    found.append((None, finding))
                continue
            if finding.rule_id == MARKER_RULE:
                marked.add(number)
                continue
            found.append((target, replace(finding, file=target.report_path, commit=target.commit)))
        if marked != set(self.targets):
            ok = False
        return found, ok


def add_or_fail(repo: CopyRepo, target: Target, data: bytes, fail: Callable[[], None]) -> bool:
    """写しに足す。足せなければ失敗の印を立てる。"""
    try:
        repo.add(target, data)
        return True
    except CopyError:
        fail()
        return False


def add_leaves(
    repo: CopyRepo, leaves: Iterable[Leaf | ArchiveError], commit: str, parent: str, path: str, fail: Callable[[], None]
) -> int:
    """アーカイブの葉を写しに足す。展開か追加の失敗には印を立て、残りを続ける。戻り値は、失敗も含めた葉の数。"""
    count = 0
    for leaf in leaves:
        count += 1
        if isinstance(leaf, ArchiveError):
            fail()
        else:
            add_or_fail(repo, Target(commit, parent, path, leaf.eval_path, leaf.report_path), leaf.data, fail)
    return count
