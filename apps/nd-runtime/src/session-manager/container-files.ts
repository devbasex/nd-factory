import { readFile } from "node:fs/promises";
import { APPROVAL_EVIDENCE_DIR } from "@nd-factory/contracts/approval-evidence";
import { type CommandResult, receiveFile } from "../command.ts";
import { readSessionFiles } from "../session-image.ts";
import { IMAGE_RUNTIME, SCRIPT, SHORT_MS, Superseded } from "../session-containers.ts";
import type { ManagerDeps } from "./host.ts";

// 動いているコンテナの中へ、ファイルと手順を置く。中身は引数に載せず、標準入力で渡す

/** コンテナの tmux の設定。tmux のサーバーが起動するときに読む */
export const TMUX_CONF = "/etc/tmux.conf";
/** コンテナの中の手順を入れ替え、その手順で `ndf`・`nd-approvals`・`claude` の入口と、シークレットの読み込みのスクリプトを置く */
const REPLACE_SCRIPT = `${receiveFile("644")}; bash "$1" ndf-entry && bash "$1" approvals-entry && bash "$1" secrets-entry && exec bash "$1" claude-entry`;
/**
 * 承認の証拠の置き場が無ければ作り、ファイルを置く。読むだけなら中の利用者にもできる。
 * umask が 0 の Docker（rootless など）では、書きかけのファイルをだれでも開けて、置いた後も書けるので、umask を決めてから書く
 */
const RECEIVE_APPROVAL_FILE = `umask 022; test -d ${APPROVAL_EVIDENCE_DIR} || mkdir -m 755 ${APPROVAL_EVIDENCE_DIR} || exit 1; ${receiveFile("644")}`;

/** ファイル `path` を、標準入力の `text` にするコマンド。空の文字列なら消す */
export const fileCommand = (path: string, text: string): string[] => (text === "" ? ["rm", "-f", path] : ["sh", "-c", receiveFile("644"), "sh", path, String(Buffer.byteLength(text))]);
/** 承認の証拠の置き場に、標準入力の `text` を置くコマンド */
export const approvalFileCommand = (name: string, text: string): string[] => ["sh", "-c", RECEIVE_APPROVAL_FILE, "sh", `${APPROVAL_EVIDENCE_DIR}/${name}`, String(Buffer.byteLength(text))];
/** 手順を、標準入力の `text` に入れ替えるコマンド */
export const scriptCommand = (text: string): string[] => ["sh", "-c", REPLACE_SCRIPT, "sh", SCRIPT[1], String(Buffer.byteLength(text))];

/** コンテナの中のファイル */
export function createContainerFiles(deps: ManagerDeps) {
  const { docker, signal } = deps;

  /**
   * `user` で、コンテナの中のファイルを `text` にする。空の文字列なら消す。置けたら真。
   * セッションのコンテナは `--cap-drop ALL` で動くので、0 番でも能力が無く、root の持つ場所にしか書けない。セッションの利用者の持つ場所（作業場所）は、その利用者で書く（#1886）
   */
  const writeFileAs = async (user: string, container: string, path: string, text: string): Promise<CommandResult | null> => {
    return await docker(["exec", "--interactive", "--user", user, container, ...fileCommand(path, text)], { input: text, timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
  };

  /** root で、コンテナの中の読むだけのファイル（root の持つ場所にあるもの）を `text` にする。空の文字列なら消す。置けたら真 */
  const writeRootFile = async (container: string, path: string, text: string): Promise<boolean> => (await writeFileAs("0", container, path, text))?.code === 0;

  /** root で、承認の証拠の置き場にファイルを置く。置き場も root のものにするので、中の利用者は書くことも、消すことも、置き場ごと差し替えることもできない */
  const writeApprovalFile = async (container: string, name: string, text: string): Promise<boolean> => {
    return (await docker(["exec", "--interactive", "--user", "0", container, ...approvalFileCommand(name, text)], { input: text, timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null))?.code === 0;
  };

  /** root のファイルを今の版に置き換える。できなければ、記録に残して、今あるもので続ける */
  const refreshFile = async (container: string, path: string, text: string, problem: string): Promise<void> => {
    const done = await docker(["exec", "--interactive", "--user", "0", container, "sh", "-c", receiveFile("644"), "sh", path, String(Buffer.byteLength(text))], { input: text, timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).then((result) => result.code === 0, () => false);
    if (signal?.aborted === true) throw new Superseded();
    if (!done) deps.onProblem(problem);
  };

  /** Claude Code の起動の前に、tmux の設定と、hook の元になる nd ランタイムを今の版にする。前のイメージから作ったコンテナにも、再開で届く */
  const refreshFiles = async (container: string): Promise<void> => {
    await refreshFile(container, TMUX_CONF, (deps.files ?? (await readSessionFiles()))["tmux.conf"], "session_tmux_conf_not_refreshed");
    // 前の版のままだと、会話の始まりを前の版の hook が受け、その版の知らないこと（続きの会話のつなぎなど）が抜ける。
    // イメージは配布物を持たない（版をまたいで同じイメージを使う）ので、ここで置いたものを session.sh の start が使う
    await refreshFile(container, IMAGE_RUNTIME, await readFile(deps.bundlePath, "utf8"), "session_hook_not_refreshed");
  };

  /** コンテナの中の手順を今の版にする。手順と、`ndf`・`nd-approvals`・`claude` の入口は root のもので、会話の利用者（node）には書けないままにする */
  const replaceScript = async (container: string): Promise<CommandResult> => {
    const text = (deps.files ?? (await readSessionFiles()))["session.sh"];
    return await docker(["exec", "--interactive", "--user", "0", container, ...scriptCommand(text)], { input: text, timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) });
  };

  return { writeFileAs, writeRootFile, writeApprovalFile, refreshFiles, replaceScript };
}
export type ContainerFiles = ReturnType<typeof createContainerFiles>;
