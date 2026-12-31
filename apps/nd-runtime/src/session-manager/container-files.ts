import { APPROVAL_EVIDENCE_DIR } from "@nd-factory/contracts/approval-evidence";
import type { DockerOperation } from "@nd-factory/contracts/runtime-channel";
import type { BundledFile, PlacedFile } from "@nd-factory/contracts/runtime-channel/session-containers";
import { receiveFile } from "../command.ts";
import type { CommandResult } from "../command.ts";
import { exitCodeOf, SCRIPT, Superseded } from "../session-containers.ts";
import type { InstructionDeps, SessionOperations } from "./host.ts";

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

/** ファイルを置く。umask が 0 の Docker（rootless など）では、書きかけのファイルをだれでも開けて、置いた後も書けるので、umask を決めてから書く */
const RECEIVE_FILE = `umask 022; ${receiveFile("644")}`;
/** ファイル `path` を、標準入力の `text` にするコマンド。空の文字列なら消す */
export const fileCommand = (path: string, text: string): string[] => (text === "" ? ["rm", "-f", path] : ["sh", "-c", RECEIVE_FILE, "sh", path, String(Buffer.byteLength(text))]);
/** 承認の証拠の置き場に、標準入力の `text` を置くコマンド */
export const approvalFileCommand = (name: string, text: string): string[] => ["sh", "-c", RECEIVE_APPROVAL_FILE, "sh", `${APPROVAL_EVIDENCE_DIR}/${name}`, String(Buffer.byteLength(text))];
/** 手順を、標準入力の `text` に入れ替えるコマンド */
export const scriptCommand = (text: string): string[] => ["sh", "-c", REPLACE_SCRIPT, "sh", SCRIPT[1], String(Buffer.byteLength(text))];

/** コンテナの中のファイル。管理者で置くものは、置き場の決まった Docker の決めた操作（docker-operations/session-files.ts）で置く */
export function createContainerFiles(deps: InstructionDeps, { operate }: SessionOperations) {
  const { signal } = deps;

  /** 決めた操作で置く。結果を返し、断られても打てなくても投げずに null にする */
  const placed = async (operation: DockerOperation): Promise<CommandResult | null> => await operate(operation).catch(() => null);

  /** 会話の利用者は読むだけのファイルを `text` にする。空の文字列なら消す */
  const placeFile = async (sessionId: string, file: PlacedFile, text: string): Promise<CommandResult | null> => await placed({ name: "session_file_place", session_id: sessionId, file, text });
  /** 本体が中身を持つファイルを今の版にする */
  const placeBundle = async (sessionId: string, bundle: BundledFile): Promise<CommandResult | null> => await placed({ name: "session_bundle_place", session_id: sessionId, bundle });

  /** ファイルを今の版に置き換える。できなければ、記録に残して、今あるもので続ける */
  const refreshFile = async (sessionId: string, bundle: BundledFile, problem: string): Promise<void> => {
    const done = await placeBundle(sessionId, bundle);
    if (signal?.aborted === true) throw new Superseded();
    if (done?.code !== 0) deps.onProblem(problem, { session_id: sessionId, ...exitCodeOf(done) });
  };

  /** Claude Code の起動の前に、tmux の設定と、hook の元になる nd ランタイムを今の版にする。前のイメージから作ったコンテナにも、再開で届く */
  const refreshFiles = async (sessionId: string): Promise<void> => {
    await refreshFile(sessionId, "tmux_conf", "session_tmux_conf_not_refreshed");
    // 前の版のままだと、会話の始まりを前の版の hook が受け、その版の知らないこと（続きの会話のつなぎなど）が抜ける。
    // イメージは配布物を持たない（版をまたいで同じイメージを使う）ので、ここで置いたものを session.sh の start が使う
    await refreshFile(sessionId, "runtime", "session_hook_not_refreshed");
  };

  /** コンテナの中の手順を今の版にする。手順と、`ndf`・`nd-approvals`・`claude` の入口は root のもので、会話の利用者（node）には書けないままにする */
  const replaceScript = async (sessionId: string): Promise<CommandResult | null> => await placeBundle(sessionId, "script");

  return { placed, placeFile, placeBundle, refreshFiles, replaceScript };
}
export type ContainerFiles = ReturnType<typeof createContainerFiles>;
