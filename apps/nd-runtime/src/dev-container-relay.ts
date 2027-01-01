import { readFile } from "node:fs/promises";
import type { CollectRequest, CollectResponse, MessageState, ProjectDocumentPlace, SessionMessage } from "@nd-factory/contracts/machine-endpoint";
import { BATCH_BODY_LIMIT, type DevContainer, type DevContainerRequest } from "@nd-factory/contracts/rows/local";
import type { DevContainerCommand, DevContainersFound } from "@nd-factory/contracts/runtime-channel/dev-containers";
import { newTokenSecret } from "@nd-factory/core/ids";
import { COLLECT_TIMEOUT_MS, type CollectResult, type Cursor, DEV_CONTAINER_ID_FILE, DEV_RELAY_DIR } from "./collect.ts";
import type { CommandResult } from "./command.ts";
import { confirmMine, type DevContainerDeps, type DevContainerScan } from "./dev-containers.ts";
import type { ImageFile } from "./message-images.ts";
import { hookSettingsText, shellQuote } from "./hook-settings.ts";
import { RUNTIME_FILE } from "./install.ts";
import type { QuestionAnswer } from "./questions.ts";
import { DEV_DOCUMENT_PLACE_FILE, DOCUMENT_ENTRY, placeDocumentsArgs } from "./shared-documents.ts";
import type { DevContainerChoice } from "./state.ts";
import { sha256Hex } from "./tail.ts";

// 開発コンテナを作り直さずに、中の会話を集める部分（docs/nd-factory/detail/dev-containers.md の「開発コンテナを作り直さずに表示する」）。
// 持ち主がフロントかラベルで選んだコンテナにだけ、`docker exec` で配布物と hook を置き、hook が知らせた会話の会話ログを `docker exec` で読む。
// 共有文書の置き場と `nd-doc` も、同じように置く。
// 置くのはコンテナの中だけの場所で、利用者の settings.json と、ほかのコンテナと共有しうるホームとボリュームには書かない。
// 置く・消す・読む・渡す順を進めるのは開発コンテナの範囲の仕事（session-jobs/dev-containers.ts）で、ここは持ち主の選びを持ち、頼まれたコマンドを打ってよいかを決めて打つ。
// 置く前と読む前に、今も自分のコンテナかを確かめ直す。フロントからの答えと文を渡してよいかは、呼ぶ側（run.ts）が決める

export const DEV_DIR = "/opt/nd-runtime";
const SETTINGS_DIR = "/etc/claude-code/managed-settings.d";
const SETTINGS_FILE = `${SETTINGS_DIR}/50-nd-runtime.json`;
/** 配布物を、動かせる Node.js で打つスクリプト */
const LAUNCHER = `${DEV_DIR}/run`;
const INSTALL_TIMEOUT_MS = 30_000;
const CONTAINER_NAME_MAX = 64;

const DOCUMENT_ENTRY_TEXT = `#!/bin/sh\nexec sh ${LAUNCHER} nd-doc --dev "$@"`;

/** hook のコマンド。置いたものを消した後に、動いている会話が覚えている hook が呼んでも、失敗させない */
const HOOK_COMMAND = `sh -c '[ ! -f ${LAUNCHER} ] || exec sh ${LAUNCHER} hook "$@"' hook`;

/**
 * 動いている Claude Code に、設定を読み直させる。起動したときに `managed-settings.d` が無かった会話はそこを見張らないので、置いただけでは次の起動まで hook が効かない。
 * 見張っている利用者の settings.json の、参照時刻だけを変える（中身も更新時刻も変えない。Claude Code 2.1.348 で確かめた）。探すのは、各利用者のホームと、動いているプロセスの CLAUDE_CONFIG_DIR
 */
const NUDGE = `{
  while IFS=: read -r _ _ _ _ _ h _; do
    for d in "$h"/.claude "$h"/.claude/ndf/accounts/*; do echo "$d"; done
  done < /etc/passwd
  for e in /proc/[0-9]*/environ; do tr '\\000' '\\n' 2> /dev/null < "$e" | sed -n 's/^CLAUDE_CONFIG_DIR=//p'; done
} 2> /dev/null | sort -u | while IFS= read -r d; do
  [ ! -f "$d/settings.json" ] || touch -a -t 0001010000 "$d/settings.json" 2> /dev/null || true
done`;

/** 標準入力の配布物と、引数の 大きさ・コンテナの ID・スクリプト・hook の設定 を置く。hook の設定は、呼ぶものがそろってから最後に置く */
const INSTALL = `set -eu
umask 022
mkdir -p ${DEV_DIR}/${DEV_RELAY_DIR} ${SETTINGS_DIR}
chmod 1777 ${DEV_DIR}/${DEV_RELAY_DIR}
cat > ${DEV_DIR}/new
[ "$(wc -c < ${DEV_DIR}/new)" -eq "$1" ]
mv ${DEV_DIR}/new ${DEV_DIR}/${RUNTIME_FILE}
printf '%s\\n' "$2" > ${DEV_DIR}/${DEV_CONTAINER_ID_FILE}
printf '%s' "$3" > ${DEV_DIR}/new
mv ${DEV_DIR}/new ${LAUNCHER}
printf '%s' "$4" > ${DEV_DIR}/new
mv ${DEV_DIR}/new ${SETTINGS_FILE}
${NUDGE}`;

/** 置いたものを消す。空になった設定のディレクトリも消す */
const UNINSTALL = `set -eu
rm -f ${SETTINGS_FILE} ${DOCUMENT_ENTRY}
rm -rf ${DEV_DIR}
rmdir ${SETTINGS_DIR} /etc/claude-code 2> /dev/null || true`;

/** PC を切り離すときに、置いたものを消す。引数の会話のコンテナの ID で置いたものがあるときだけ消す（docs/nd-factory/pc-stop.md の「切り離す」） */
export const detachArgs = (dockerId: string, containerId: string): string[] => ["exec", "--user", "0", dockerId, "sh", "-c", `[ "$(cat ${DEV_DIR}/${DEV_CONTAINER_ID_FILE} 2> /dev/null)" = "$1" ] || exit 0\n${UNINSTALL}`, "sh", containerId];

/** 動かす利用者に見える Node.js を選ぶ。1 つも無ければ、会話を止めないよう何もせずに終わる。`nd-doc` だけは、公開できたと取り違えないよう失敗にする */
const launcherText = (nodes: readonly string[]): string => `for node in ${nodes.map(shellQuote).join(" ")}; do
  [ -x "$node" ] && exec "$node" ${DEV_DIR}/${RUNTIME_FILE} "$@"
done
[ "$1" != nd-doc ] || { echo 'nd-doc を実行できる Node.js が見つかりません' >&2; exit 1; }
exit 0
`;

/** 会話のコンテナの ID。フォルダのパスを推し量れないよう、名前と乱数で作る。`_` を除くので、セッションのコンテナの ID（`ses_`）と重ならない */
const newContainerId = (name: string): string => `${name.toLowerCase().replace(/[^a-z0-9.-]/g, "-").replace(/^[.-]+/, "").slice(0, 50) || "dev"}-${sha256Hex(newTokenSecret()).slice(0, 6)}`;

type ResponseOf<Op extends CollectRequest["op"]> = Extract<CollectResponse, { op: Op }>;

/** 1 つのコンテナを読んだ結果。`fresh` が偽なら、この回は読めず、会話の一覧は前の回のもの（`reads` は空） */
export type DevRead = { readonly containerId: string; readonly fresh: boolean; readonly result: CollectResult };

/** 調べた結果と、持ち主の選び */
export type ChosenScan = DevContainerScan & Pick<DevContainersFound, "chosen">;
/** 調べた回に、持ち主の選びのとおりにするコンテナ。`key` は、置き終えたか消し終えたかを覚える印 */
type Plan = { readonly choice: DevContainerChoice; readonly key: string };

type Shown = { readonly container_id: string; readonly dockerId: string; readonly name: string };

/** 開発コンテナの中で打つもの。`args` は `sh` の引数 */
type DevExec = { readonly args: readonly string[]; readonly input: string; readonly timeoutMs: number };

const collectExec = (request: CollectRequest): DevExec => ({ args: [LAUNCHER, "collect", "--dev"], input: JSON.stringify(request), timeoutMs: COLLECT_TIMEOUT_MS });
/** `text` は共有文書の置き場（JSON） */
const documentsExec = (text: string): DevExec => ({ args: placeDocumentsArgs(DEV_DOCUMENT_PLACE_FILE, text, DOCUMENT_ENTRY_TEXT), input: text, timeoutMs: INSTALL_TIMEOUT_MS });

type DevContainerRelayDeps = DevContainerDeps & {
  readonly bundlePath: string;
  readonly choices: readonly DevContainerChoice[];
  /** 開発コンテナ 1 つに、会話の読み書きを頼む（session-jobs/dev-containers.ts）。できなければ null */
  readonly ask: (dockerId: string, request: CollectRequest) => Promise<CollectResponse | null>;
  /** 作り直したコンテナに設置した。会話ログのファイルの同一性が変わっている */
  readonly onRecreated: (containerId: string) => void;
  readonly onProblem: (reason: "install_failed" | "uninstall_failed" | "not_read" | "documents_not_placed") => void;
};

/** 決まったコマンドの引数と標準入力。開発コンテナの中で打つのは、ここで組むものだけ */
const execOf = async (bundlePath: string, command: DevContainerCommand, to: { readonly container_id: string; readonly nodes: readonly string[] }): Promise<DevExec> => {
  switch (command.kind) {
    case "install": {
      const runtime = await readFile(bundlePath);
      return { args: ["-c", INSTALL, "sh", String(runtime.length), to.container_id, launcherText(to.nodes), hookSettingsText(HOOK_COMMAND)], input: runtime.toString("utf8"), timeoutMs: INSTALL_TIMEOUT_MS };
    }
    case "uninstall":
      return { args: ["-c", UNINSTALL], input: "", timeoutMs: INSTALL_TIMEOUT_MS };
    case "collect":
      return collectExec(command.request);
    case "place_documents":
      return documentsExec(JSON.stringify(command.places));
  }
};

const exec = (deps: DevContainerDeps, dockerId: string, { args, input, timeoutMs }: DevExec): Promise<CommandResult> =>
  deps.docker(["exec", "--interactive", "--user", "0", dockerId, "sh", ...args], { input, timeoutMs, ...(deps.signal === undefined ? {} : { signal: deps.signal }) });

/** 持ち主の選びから見て、そのコマンドを打ってよいか。`input` は、会話への送信を持ち主が PC で許しているか */
const allows = (choice: DevContainerChoice, command: DevContainerCommand, input: boolean): boolean => {
  if (command.kind === "uninstall" || !choice.shown) return command.kind === "uninstall" && !choice.shown;
  if (command.kind !== "collect" || input) return true;
  // 会話へ何かを置くのは、送信を許しているときだけ。許しを取り消した後も、置いたものの片付けは行う
  const { request } = command;
  return request.op === "collect" || (request.op === "answer" && request.answer === null) || (request.op === "message" && request.message === null);
};

/** 選びのとおりにするコンテナを決める */
const planOf = (choices: readonly DevContainerChoice[], scan: DevContainerScan): ReadonlyMap<string, Plan> => {
  const planned = new Map<string, Plan>();
  const units = new Set<string>();
  for (const { docker_container_id: id, state } of scan.listed) {
    const facts = scan.facts.get(id);
    const choice = choices.find((c) => c.unit === facts?.unit);
    // 同じ単位のコンテナが 2 つ動いていれば、一覧の先のものだけを扱う
    if (state !== "not_installed" || facts === undefined || choice === undefined || units.has(choice.unit)) continue;
    units.add(choice.unit);
    planned.set(id, { choice, key: JSON.stringify([choice.shown, facts.started_at, facts.nodes]) });
  }
  return planned;
};

// 会話ログのパスは、別のコンテナでも同じになる（ホームを共有していれば、同じファイルのこともある）。
// nd ランタイムの中ではパスで会話ログを見分けるので、外へ出すときにコンテナの ID を付け、中へ渡すときに外す
const outside = (containerId: string, path: string): string => `${containerId}:${path}`;
const inside = (containerId: string, path: string): string => path.slice(containerId.length + 1);

/** コンテナの答えのうち、そのコンテナの会話だけを取り、パスにコンテナの ID を付ける */
const own = ({ container_id, dockerId, name }: Shown, result: CollectResult | null): CollectResult => {
  const mine = <T extends { container_id: string }>(items: readonly T[]): T[] => items.filter((item) => item.container_id === container_id);
  const path = <T extends { path: string }>(item: T): T => ({ ...item, path: outside(container_id, item.path) });
  return {
    op: "collect",
    containers: [{ container_id, container_json: true, container_name: name, changed_at: null, docker_container_id: dockerId }],
    // 一度も読めていなければ、会話が終わったと取り違えないよう、読めないと知らせる
    sessions:
      result === null
        ? [{ container_id, skipped: "unreadable" }]
        : mine(result.sessions).map((session) =>
            "skipped" in session ? session : { ...session, file: { ...session.file, transcript_path: outside(container_id, String(session.file["transcript_path"])) }, subagents: session.subagents.map(path) },
          ),
    statuses: mine(result?.statuses ?? []),
    reads: (result?.reads ?? []).map(path),
    questions: mine(result?.questions ?? []),
    messages: mine(result?.messages ?? []),
    changed_logs: mine(result?.changed_logs ?? []).map((log) => ({ ...log, logs: log.logs.map(path) })),
  };
};

/** 読む前に、今も自分のものかを確かめ直す。`docker` を使えなければ null */
const confirmed = async (deps: DevContainerDeps, added: ReadonlySet<string>, targets: readonly Shown[]) => await confirmMine(deps, added, targets.map(({ dockerId }) => dockerId));

/** 選びの記録が、置いたものと読んだものを持つ側へ知らせる出来事 */
type ChoiceEvents = {
  /** 表示をやめ、置いたものを消し終えた */
  readonly hidden: (dockerId: string, containerId: string) => void;
  /** 作り直したコンテナに置き終えた */
  readonly recreated: (containerId: string) => void;
  readonly problem: (reason: "install_failed" | "uninstall_failed") => void;
};

/** 持ち主の選びと、選びのとおりに置き終えたか消し終えたかの記録 */
function createChoiceBook(initial: readonly DevContainerChoice[], on: ChoiceEvents) {
  let choices: DevContainerChoice[] = [...initial];
  let wanted: readonly DevContainerRequest[] = [];
  /** 置き終えた・消し終えたコンテナ。起動し直すまで、1 回だけ行う。nd ランタイムを更新すると空から始まるので、写しも入れ替わる */
  const done = new Map<string, string>();
  /** Docker のコンテナの ID ごとの、最後に調べたときの単位と Node.js */
  let scanned: DevContainerScan["facts"] = new Map();
  /** 最後に調べたときの、Docker のコンテナの ID ごとの、選びのとおりにするもの */
  let plans: ReadonlyMap<string, Plan> = new Map();

  const change = (unit: string, to: Partial<DevContainerChoice>): void => {
    choices = choices.map((choice) => (choice.unit === unit ? { ...choice, ...to } : choice));
  };

  const choose = (unit: string, name: string, shown: boolean): void => void choices.push({ unit, container_id: newContainerId(name), shown, installed: null });

  /** 持ち主の選びを、作り直しても同じコンテナとみなす単位に結び付けて覚える。自分の一覧に無い ID は読み飛ばす */
  const applyWanted = (scan: DevContainerScan): void => {
    for (const { docker_container_id, show } of wanted) {
      const facts = scan.facts.get(docker_container_id);
      const name = scan.listed.find((c) => c.docker_container_id === docker_container_id)?.name;
      if (facts === undefined || name === undefined) continue;
      // ラベルのあるコンテナは、やめたことも覚える
      if (choices.some((choice) => choice.unit === facts.unit)) change(facts.unit, { shown: show });
      else if (show || facts.auto) choose(facts.unit, name, show);
    }
  };

  /** ラベルのあるコンテナのうち、持ち主がまだ選んでいないものを、表示するものとして覚える。前にやめたものは選び直さない */
  const applyLabels = (scan: DevContainerScan): void => {
    for (const { docker_container_id, name, state } of scan.listed) {
      const facts = scan.facts.get(docker_container_id);
      if (state === "not_installed" && facts?.auto === true && !choices.some((choice) => choice.unit === facts.unit)) choose(facts.unit, name, true);
    }
  };

  /** 選びのとおりに置き終えたか消し終えたことを覚える */
  const noteSettled = ({ docker_container_id: id, name }: DevContainer, { choice, key }: Plan): void => {
    if (done.get(id) === key) return;
    done.set(id, key);
    const { container_id, installed, shown, unit } = choice;
    if (!shown) return on.hidden(id, container_id);
    if (installed !== null && installed.docker_container_id !== id) on.recreated(container_id);
    change(unit, { installed: { docker_container_id: id, name: name.slice(0, CONTAINER_NAME_MAX) } });
  };

  return {
    choices: (): readonly DevContainerChoice[] => choices,
    /** この仕組みで集めたことのあるコンテナの ID か（やめたものを含む） */
    knows: (containerId: string): boolean => choices.some((choice) => choice.container_id === containerId),
    /** 持ち主の選びを受ける。前に受けたものから変わっていれば真 */
    want: (requests: readonly DevContainerRequest[]): boolean => {
      const changed = JSON.stringify(requests) !== JSON.stringify(wanted);
      wanted = requests;
      return changed;
    },
    /** 調べた一覧に持ち主の選びを当て、選びのとおりにするコンテナを返す */
    choose: (scan: DevContainerScan): DevContainersFound["chosen"] => {
      scanned = scan.facts;
      applyWanted(scan);
      applyLabels(scan);
      plans = planOf(choices, scan);
      return [...plans].map(([id, { choice, key }]) => ({ docker_container_id: id, container_id: choice.container_id, shown: choice.shown, settled: done.get(id) === key }));
    },
    /** 組み立て終えた一覧を受け、置き終えたか消し終えたことを覚える。調べた一覧に無いものと、会話のコンテナの ID が選びと違うものは捨てる */
    accept: (listed: readonly DevContainer[]): readonly DevContainer[] =>
      listed.filter((item) => {
        const plan = plans.get(item.docker_container_id);
        if (!scanned.has(item.docker_container_id) || (item.container_id !== undefined && item.container_id !== plan?.choice.container_id)) return false;
        if (plan === undefined) return true;
        const { shown } = plan.choice;
        if ((item.state === "shown") === shown) noteSettled(item, plan);
        else on.problem(shown ? "install_failed" : "uninstall_failed");
        return true;
      }),
    shownNow: (): Shown[] => choices.flatMap(({ container_id, shown, installed }) => (shown && installed !== null ? [{ container_id, dockerId: installed.docker_container_id, name: installed.name }] : [])),
    /** 最後に調べたときの単位と Node.js と、持ち主の選び */
    find: (dockerId: string) => {
      const facts = scanned.get(dockerId);
      // nd ランタイムを起こし直した直後と、一時的に中を見られなかった回は、前に置いたコンテナの ID で選びと結び付ける
      return { facts, choice: choices.find(({ unit, installed }) => (facts === undefined ? installed?.docker_container_id === dockerId : unit === facts.unit)) };
    },
  };
}

/** 表示しているコンテナに、共有文書の置き場と `nd-doc` を置く部分 */
function createDocumentPlacer(deps: DevContainerRelayDeps, shownNow: () => readonly Shown[]) {
  /** Docker のコンテナの ID ごとに、置き終えたか置いている、共有文書の置き場（JSON） */
  const documentPlaces = new Map<string, string>();

  return {
    forget: (dockerId: string): void => void documentPlaces.delete(dockerId),
    /** 表示しているコンテナに、共有文書の置き場と `nd-doc` を置く（docs/nd-factory/shared-documents.md の「置き場をコンテナへ伝える」）。前に置いたものから変わったときだけ置き、止まっているものと置けなかったものは、次に呼ばれたときに試し直す */
    placeDocuments: async (added: ReadonlySet<string>, places: readonly ProjectDocumentPlace[]): Promise<void> => {
      const text = JSON.stringify(places);
      const targets = shownNow().filter(({ dockerId }) => documentPlaces.get(dockerId) !== text);
      if (targets.length === 0) return;
      for (const { dockerId } of targets) documentPlaces.set(dockerId, text);
      const mine = await confirmed(deps, added, targets).catch(() => null);
      await Promise.all(
        targets.map(async ({ dockerId }) => {
          const running = mine?.get(dockerId)?.running === true;
          if (running && (await exec(deps, dockerId, documentsExec(text)).then((result) => result.code === 0, () => false))) return;
          // 待つ間に新しい置き場を置き始めていれば、その結果に任せる
          if (documentPlaces.get(dockerId) === text) documentPlaces.delete(dockerId);
          if (running && deps.signal?.aborted !== true) deps.onProblem("documents_not_placed");
        }),
      );
    },
  };
}

/** 表示しているコンテナの会話を読み、答えと文を渡す部分 */
function createConversations(deps: DevContainerRelayDeps, shownNow: () => readonly Shown[]) {
  /** コンテナの ID ごとに、最後に読めた結果 */
  const last = new Map<string, CollectResult>();

  const ask = async <Op extends CollectRequest["op"]>(dockerId: string, request: CollectRequest & { op: Op }): Promise<ResponseOf<Op> | null> => {
    const response = await deps.ask(dockerId, request);
    return response?.op === request.op ? (response as ResponseOf<Op>) : null;
  };

  /** 表示しているコンテナ 1 つへ、今も自分のものかを確かめてから頼む。渡せなければ null */
  const tell = async (added: ReadonlySet<string>, request: Extract<CollectRequest, { op: "answer" } | { op: "message" } | { op: "image" }>): Promise<ResponseOf<"answer" | "message" | "image"> | null> => {
    const target = shownNow().find(({ container_id }) => container_id === request.container_id);
    if (target === undefined || (await confirmed(deps, added, [target]))?.get(target.dockerId)?.running !== true) return null;
    return await ask(target.dockerId, request);
  };

  return {
    forget: (containerId: string): void => void last.delete(containerId),
    /** 表示しているコンテナを並べて読む。止まったものと、この回に読めないものは、前の回の会話の一覧を返す。無くなったものと、自分のものと確かめられないものは返さない */
    collect: async (added: ReadonlySet<string>, cursors: readonly Cursor[], changedSince: number | undefined): Promise<readonly DevRead[]> => {
      const targets = shownNow();
      if (targets.length === 0) return [];
      const mine = await confirmed(deps, added, targets);
      const reads = await Promise.all(
        targets.map(async (target): Promise<DevRead[]> => {
          const { container_id: containerId, dockerId } = target;
          const state = mine?.get(dockerId);
          if (mine !== null && state === undefined) return [];
          const response =
            state?.running !== true
              ? null
              : await ask(dockerId, {
                  op: "collect",
                  cursors: cursors.flatMap((cursor) => (cursor.container_id === containerId ? [{ ...cursor, path: inside(containerId, cursor.path) }] : [])),
                  max_bytes: BATCH_BODY_LIMIT,
                  ...(changedSince === undefined ? {} : { changed_since: changedSince }),
                });
          if (response === null) {
            if (state?.running === true) deps.onProblem("not_read");
            const before = last.get(containerId);
            return [{ containerId, fresh: false, result: before === undefined ? own(target, null) : { ...before, reads: [], changed_logs: [] } }];
          }
          const result = own(target, response);
          last.set(containerId, result);
          return [{ containerId, fresh: true, result }];
        }),
      );
      return reads.flat();
    },
    /** 会話の問いへ答えを置く（null なら確定した答えを片付ける）。置けなければ偽 */
    answer: async (added: ReadonlySet<string>, { container_id, session_id, question_id }: { container_id: string; session_id: string; question_id: string }, answer: QuestionAnswer | null): Promise<boolean> =>
      (await tell(added, { op: "answer", container_id, session_id, question_id, answer })) !== null,
    /** 会話へ文を置き（null なら確定した文を片付ける）、置いた後の状態を返す。置けなければ null */
    message: async (added: ReadonlySet<string>, { container_id, session_id }: { container_id: string; session_id: string }, message: SessionMessage | null): Promise<MessageState | null> => {
      const response = await tell(added, { op: "message", container_id, session_id, message });
      return response?.op === "message" ? response.state : null;
    },
    /** 会話の文に添える画像を書き、コンテナの中の絶対パスを返す。書けなければ null */
    image: async (added: ReadonlySet<string>, { container_id, session_id, input_id }: { container_id: string; session_id: string; input_id: string }, image: ImageFile): Promise<string | null> => {
      const response = await tell(added, { op: "image", container_id, session_id, input_id, ...image });
      return response?.op === "image" ? response.path : null;
    },
  };
}

/** 選びの記録と、置く部分・読む部分をつなぎ、仕事が頼んだコマンドを打つ */
export function createDevContainerRelay(deps: DevContainerRelayDeps) {
  const book = createChoiceBook(deps.choices, {
    hidden: (dockerId, containerId) => {
      documents.forget(dockerId);
      conversations.forget(containerId);
    },
    recreated: (containerId) => {
      conversations.forget(containerId);
      deps.onRecreated(containerId);
    },
    problem: deps.onProblem,
  });
  const documents = createDocumentPlacer(deps, book.shownNow);
  const conversations = createConversations(deps, book.shownNow);

  return {
    choices: book.choices,
    knows: book.knows,
    want: book.want,
    choose: book.choose,
    accept: book.accept,
    /**
     * 開発コンテナの範囲の仕事が頼んだ、決まったコマンドを打つ（docker-operations/dev-containers.ts）。置くのと読むのは持ち主が表示を始めたコンテナ、消すのは表示をやめたコンテナにだけ打つ。
     * それ以外と、今は自分のものと確かめられないコンテナなら null
     */
    run: async (added: ReadonlySet<string>, input: boolean, dockerId: string, command: DevContainerCommand): Promise<CommandResult | null> => {
      const { facts, choice } = book.find(dockerId);
      if (choice === undefined || !allows(choice, command, input) || (command.kind === "install" && facts === undefined)) return null;
      const prepared = await execOf(deps.bundlePath, command, { container_id: choice.container_id, nodes: facts?.nodes ?? [] });
      return (await confirmMine(deps, added, [dockerId]))?.get(dockerId)?.running === true ? await exec(deps, dockerId, prepared) : null;
    },
    placeDocuments: documents.placeDocuments,
    collect: conversations.collect,
    answer: conversations.answer,
    message: conversations.message,
    image: conversations.image,
  };
}
