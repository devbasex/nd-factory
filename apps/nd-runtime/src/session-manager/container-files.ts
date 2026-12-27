import { APPROVAL_EVIDENCE_DIR } from "@nd-factory/contracts/approval-evidence";
import type { DockerOperation } from "@nd-factory/contracts/runtime-channel";
import { type BundledFile, type PlacedFile, sessionOutcome } from "@nd-factory/contracts/runtime-channel/session-containers";
import { type CommandResult, receiveFile } from "../command.ts";
import { SESSION_USER } from "../docker-operations/area.ts";
import { SCRIPT, SHORT_MS, Superseded } from "../session-containers.ts";
import type { ManagerDeps, SessionHost } from "./host.ts";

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

/** コンテナの中のファイル。管理者で置くものは、置き場の決まった Docker の決めた操作（docker-operations/session-files.ts）で置く */
export function createContainerFiles(deps: ManagerDeps, { operate }: SessionHost) {
  const { docker, signal } = deps;

  /** セッションの利用者で、その利用者の持つ場所（作業場所）のファイルを `text` にする。セッションのコンテナは `--cap-drop ALL` で動くので、0 番でもここには書けない（#1886） */
  const writeWorkFile = async (container: string, path: string, text: string): Promise<CommandResult | null> => {
    return await docker(["exec", "--interactive", "--user", SESSION_USER, container, ...fileCommand(path, text)], { input: text, timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
  };

  /** 決めた操作で置く。置けたら真。断られても打てなくても、投げずに偽にする */
  const placed = async (operation: DockerOperation): Promise<boolean> =>
    await operate(operation).then((result) => {
      const outcome = sessionOutcome.parse(result);
      return "code" in outcome && outcome.code === 0;
    }).catch(() => false);

  /** 会話の利用者は読むだけのファイルを `text` にする。空の文字列なら消す。置けたら真 */
  const placeFile = async (sessionId: string, file: PlacedFile, text: string): Promise<boolean> => await placed({ name: "session_file_place", session_id: sessionId, file, text });
  /** 本体が中身を持つファイルを今の版にする。置けたら真 */
  const placeBundle = async (sessionId: string, bundle: BundledFile): Promise<boolean> => await placed({ name: "session_bundle_place", session_id: sessionId, bundle });

  /** ファイルを今の版に置き換える。できなければ、記録に残して、今あるもので続ける */
  const refreshFile = async (sessionId: string, bundle: BundledFile, problem: string): Promise<void> => {
    const done = await placeBundle(sessionId, bundle);
    if (signal?.aborted === true) throw new Superseded();
    if (!done) deps.onProblem(problem);
  };

  /** Claude Code の起動の前に、tmux の設定と、hook の元になる nd ランタイムを今の版にする。前のイメージから作ったコンテナにも、再開で届く */
  const refreshFiles = async (sessionId: string): Promise<void> => {
    await refreshFile(sessionId, "tmux_conf", "session_tmux_conf_not_refreshed");
    // 前の版のままだと、会話の始まりを前の版の hook が受け、その版の知らないこと（続きの会話のつなぎなど）が抜ける。
    // イメージは配布物を持たない（版をまたいで同じイメージを使う）ので、ここで置いたものを session.sh の start が使う
    await refreshFile(sessionId, "runtime", "session_hook_not_refreshed");
  };

  /** コンテナの中の手順を今の版にする。手順と、`ndf`・`nd-approvals`・`claude` の入口は root のもので、会話の利用者（node）には書けないままにする。できたら真 */
  const replaceScript = async (sessionId: string): Promise<boolean> => await placeBundle(sessionId, "script");

  return { writeWorkFile, placed, placeFile, placeBundle, refreshFiles, replaceScript };
}
export type ContainerFiles = ReturnType<typeof createContainerFiles>;
