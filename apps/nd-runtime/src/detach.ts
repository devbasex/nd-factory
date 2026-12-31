import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type ClientContext, sendSigned } from "./client.ts";
import { spawnApart } from "./command.ts";
import { type ChangesDeps, choicesOf, exportLeftover, type Leftover, type LeftoverChoice, pushLeftover, readLeftovers, type Saved } from "./detach-changes.ts";
import { type Inventory, measureResources, namesOf, readInventory, removeResources } from "./detach-removal.ts";
import { answeredChoice, DETACH_LOCK, type DetachRecord, readDetachRecord, settledChoice, writeDetachRecord } from "./detach-record.ts";
import { detachArgs } from "./dev-container-relay.ts";
import { isStateDir } from "./install.ts";
import type { Io } from "./io.ts";
import type { OsNotifier } from "./os-notice.ts";
import { type PcStopDeps, readStopMark, stopMachine } from "./pc-stops.ts";
import type { Reserve } from "./storage-reserve.ts";
import { acquireLock, type DevContainerChoice, lockOwner, readState, readTextOrNull } from "./state.ts";

// `detach`: PC を nd-factory から切り離す（docs/nd-factory/pc-stop.md の「切り離す」）。
// 休ませるのと同じ順で止め、残っている変更の残し方をすべて選んで済ませ、1 回だけ確認してから消し、残っていないことを確かめる。
// 選んでいないものが 1 つでもあれば、消すコマンドを打たない

const SHORT_MS = 60_000;
/** 常駐サービスを消した後に、常駐のプロセスが終わるのを待つ長さ */
const SERVICE_END_MS = 30_000;
const SERVICE_POLL_MS = 500;
/** 土台のイメージは、上に重ねたものを消した後でないと消えないことがあるので、もう 1 回試す */
const REMOVE_TRIES = 2;
/** 登録の解除を頼む回数と間隔。常駐の要求と重なって断られることがあるので、試し直す */
const DELETE_TRIES = 3;
const DELETE_RETRY_MS = 3_000;
/** 残りを消すプロセスが、Docker を呼べるまで待つ回数と間隔。PC の起動の直後は、まだ動いていないことがある */
const DOCKER_TRIES = 60;
const DOCKER_RETRY_MS = 10_000;

/** 残りを消すプロセスを起こすコマンドの名前（使い方には出さない） */
export const REMOVAL_COMMAND = "detach-removal";
/** 常駐サービスを消すと常駐は終わるので、残りは別のプロセスで消す */
export const spawnRemoval = ({ execPath, scriptPath }: Pick<Io, "execPath" | "scriptPath">): void => spawnApart(execPath, [scriptPath, REMOVAL_COMMAND]);

/** 書き出すフォルダの置き場 */
export const exportRootOf = (home: string): string => join(home, "nd-factory-export");

/** 残し方を行うのに使う部品 */
export type CarryDeps = ChangesDeps & {
  /** 書き出すフォルダの置き場（`~/nd-factory-export`） */
  readonly exportRoot: string;
  /** push するブランチの名前に入れる、PC の名前 */
  readonly pcName: string;
  readonly now: () => number;
};

/** PC から消すのに使う部品 */
export type RemovalStepsDeps = Omit<PcStopDeps, "disableService" | "enableService" | "reserveReady"> & {
  reserve: Pick<Reserve, "release" | "verified">;
  /** 常駐サービスの設定のファイル */
  serviceFile: string;
  /** PC の hook と常駐サービスを消す。失敗したら理由を出して偽 */
  removeService: () => Promise<boolean>;
  /** サーバーに登録の解除を頼む。解除できたと確かめられなければ偽 */
  deleteRegistration: () => Promise<boolean>;
};

export type DetachDeps = RemovalStepsDeps &
  CarryDeps & {
    /** 端末で人が答えられるか */
    interactive: boolean;
    ask: (question: string) => Promise<string>;
  };

const CHOICES: Readonly<Record<LeftoverChoice, { readonly letter: string; readonly label: string; readonly done: string }>> = {
  push: { letter: "p", label: "push する", done: "push しました" },
  export: { letter: "e", label: "PC に書き出す", done: "書き出しました" },
  discard: { letter: "d", label: "捨てる", done: "捨てます（まだ削除していません）" },
};
const QUIT = "q";

/** 済ませた残し方。`digest` は、そのときの中身 */
type Settled = ReadonlyMap<string, { readonly digest: string; readonly choice: LeftoverChoice }>;

/** 端末を乱す文字を除く。ファイルの名前は、セッションの中の AI も決められる */
const plain = (text: string): string => text.replace(/[\p{Cc}\p{Cf}]/gu, "?");

const isSettled = (settled: Settled, item: Leftover): boolean => settled.get(item.key)?.digest === item.digest;

function describe(item: Leftover): string {
  const session = `セッション ${item.sessionId}${item.repository === "" ? "" : `（${item.repository}）`}`;
  if (item.kind === "volume") return `${session}: 中を読めないため、残っている変更を数えられません`;
  const place = item.kind === "files" ? "リポジトリの外に置いたファイル" : item.kind === "earlier" ? `前の作業場所（${item.path}）` : item.path;
  const counts = item.kind === "files" ? `${item.changes} 個` : item.kind === "earlier" ? `ファイル ${item.changes} 個` : `未コミット ${item.changes}・未 push ${item.commits}・stash ${item.stashes}`;
  return plain(`${session} ${place}: ${counts}${item.unknown ? "（ほかに、数えられない所があります）" : ""}`);
}

function showLeftovers(deps: DetachDeps, items: readonly Leftover[], settled: Settled): void {
  if (items.length === 0) {
    deps.out("セッションに残っている変更はありません");
    return;
  }
  deps.out("セッションに残っている変更があります。削除すると元に戻せません（.gitignore で除いているファイルは数えません）:");
  items.forEach((item, i) => {
    const before = settled.get(item.key);
    deps.out(`  ${i + 1}. ${describe(item)}${before !== undefined && isSettled(settled, item) ? ` → ${CHOICES[before.choice].done}` : ""}`);
  });
}

/** 済んでいないものの残し方を 1 つずつ聞く。選ぶまで次へ進まない。やめたら null */
async function choose(deps: DetachDeps, items: readonly Leftover[], settled: Settled, answered: (item: Leftover) => LeftoverChoice | undefined): Promise<ReadonlyMap<Leftover, LeftoverChoice> | null> {
  const chosen = new Map<Leftover, LeftoverChoice>();
  const unsettled = items.filter((item) => !isSettled(settled, item));
  for (const item of unsettled) {
    const choice = answered(item);
    if (choice === undefined) continue;
    chosen.set(item, choice);
    deps.out(`${items.indexOf(item) + 1}. は、フロントで選んだ「${CHOICES[choice].label}」を使います`);
  }
  const pending = unsettled.filter((item) => !chosen.has(item));
  if (pending.length > 0) {
    deps.out("コミット済みのものは push、未コミットのものは PC への書き出しがおすすめです。");
    deps.out("push すると、書きかけのファイルも新しいブランチに入ります。公開リポジトリでは誰でも読めます。");
  }
  for (const item of pending) {
    const choices = choicesOf(item);
    const guide = choices.map((c) => `[${CHOICES[c].letter}] ${CHOICES[c].label}`).join(" / ");
    let choice: LeftoverChoice | undefined;
    while (choice === undefined) {
      const answer = (await deps.ask(`${items.indexOf(item) + 1}. をどうしますか? ${guide} / [${QUIT}] キャンセル: `)).trim().toLowerCase();
      if (answer === QUIT) return null;
      choice = choices.find((c) => CHOICES[c].letter === answer);
    }
    chosen.set(item, choice);
  }
  return chosen;
}

const two = (n: number): string => String(n).padStart(2, "0");

/** 残し方を行う。`count` は、この回に付けたブランチの名前の通し番号 */
export async function carryOut(deps: CarryDeps, item: Leftover, choice: LeftoverChoice, count: number): Promise<Saved> {
  const at = new Date(deps.now());
  const date = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
  const pc = deps.pcName.replace(/[^A-Za-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "pc";
  const prefix = `nd-detach/${pc}/${date}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}-${count}`;
  switch (choice) {
    case "push":
      return await pushLeftover(deps, item, prefix);
    case "export":
      return await exportLeftover(deps, item, prefix, join(deps.exportRoot, date));
    case "discard":
      return { ok: true, where: [] };
  }
}

/** すべての変更の残し方を選んで済ませ、数え直しても変わっていなくなるまで繰り返す。やめるか、Docker を呼べなければ stopped */
async function settleLeftovers(deps: DetachDeps, settled: Map<string, { digest: string; choice: LeftoverChoice }>, record: DetachRecord | null): Promise<"settled" | "stopped"> {
  let count = 0;
  /** フロントで選んだ答えのとおりに残せなかったもの。選び直してもらう */
  const refused = new Set<string>();
  for (;;) {
    const items = await readLeftovers(deps);
    if (items === null) {
      deps.out("Docker を呼べないため、残っている変更を数えられません");
      return "stopped";
    }
    for (const item of items) {
      const choice = settledChoice(record, item);
      if (choice !== undefined && !settled.has(item.key)) settled.set(item.key, { digest: item.digest, choice });
    }
    showLeftovers(deps, items, settled);
    const chosen = await choose(deps, items, settled, (item) => (record === null || refused.has(item.key) ? undefined : answeredChoice(record.answers, item)));
    if (chosen === null) return "stopped";
    let failed = false;
    for (const [item, choice] of chosen) {
      count += 1;
      const saved = await carryOut(deps, item, choice, count);
      if (saved.ok) {
        settled.set(item.key, { digest: item.digest, choice });
        for (const where of saved.where) deps.out(`${CHOICES[choice].done}: ${where}`);
      } else {
        failed = true;
        refused.add(item.key);
        deps.out(`${describe(item)}\n  ${CHOICES[choice].label}のに失敗しました。もう一度選んでください:\n${saved.reason.split("\n").map((line) => `    ${plain(line)}`).join("\n")}`);
      }
    }
    if (!failed && (await isUnchanged(deps, settled))) return "settled";
    if (!failed) deps.out("選んでいる間に、残っている変更が変わりました。もう一度確認してください");
  }
}

/** 今残っている変更が、すべて残し方を済ませたときのままか。数えられなければ偽 */
async function isUnchanged(deps: ChangesDeps, settled: Settled): Promise<boolean> {
  const items = await readLeftovers(deps);
  return items !== null && items.every((item) => isSettled(settled, item));
}

const gigabytes = (bytes: number): string => `${(bytes / 1_000_000_000).toFixed(1)} GB`;

/** 会話の表示のために hook を置いた、利用者のコンテナ */
type Hooked = { readonly dockerId: string; readonly containerId: string; readonly name: string; readonly running: boolean };

/** hook を置いたままのコンテナ。もう無いコンテナと、表示をやめて hook を消した止まっているコンテナは入れない */
async function hookedContainers(deps: RemovalStepsDeps, choices: readonly DevContainerChoice[]): Promise<Hooked[]> {
  const found = await Promise.all(
    choices.map(async ({ installed, container_id, shown }): Promise<Hooked[]> => {
      if (installed === null) return [];
      const state = await deps.docker(["container", "inspect", "--format", "{{.State.Running}}", installed.docker_container_id], { timeoutMs: SHORT_MS }).catch(() => null);
      const running = state?.stdout.trim() === "true";
      return state?.code === 0 && (running || shown) ? [{ dockerId: installed.docker_container_id, containerId: container_id, name: installed.name, running }] : [];
    }),
  );
  return found.flat();
}

/** 消すものと残すものを並べる */
async function showPlan(deps: DetachDeps, found: Inventory, hooked: readonly Hooked[]): Promise<void> {
  const sizes = await measureResources(deps, found);
  const size = (bytes: number | undefined): string => (bytes === undefined ? "" : `（${gigabytes(bytes)}）`);
  deps.out("次のものを、このPC から削除します。元に戻せません:");
  deps.out(`  - コンテナ ${found.containers.length} 個`);
  deps.out(`  - ボリューム ${found.volumes.length} 個${size(sizes?.volumes)}。セッションのファイルと会話、Claude・GitHub などのログインを含みます`);
  deps.out(`  - セッションのイメージ ${found.images.length} 個${size(sizes?.images)}`);
  deps.out(`  - 端末キー・登録トークン・ログ・ディスクの予備（${deps.dir}）`);
  deps.out("  - 常駐サービスと Claude Code の hook");
  deps.out("  - サーバーにあるこのPC の登録。フロントでも、このPC の会話を読めなくなります");
  deps.out("次のものは残します:");
  deps.out(`  - ほかのコンテナ ${found.kept} 個と、そのイメージとボリューム`);
  deps.out(`  - 書き出したフォルダ（${deps.exportRoot}）`);
  deps.out("  - PC の Claude と GitHub のログイン・Node.js・Docker と、Docker が取得した公開イメージとビルドのキャッシュ");
  if (found.others.length > 0) deps.out(`  - このPC の別の登録のもの（${found.others.join(", ")}）と、一緒に使っているイメージ・会話の受け渡しのボリューム`);
  if (found.relayUsers.length > 0) deps.out(`会話の受け渡しのボリュームは、次のコンテナが使っている間は削除できません。先にコンテナを削除してください: ${found.relayUsers.join(", ")}`);
  const stopped = hooked.filter(({ running }) => !running).map(({ name }) => name);
  if (stopped.length > 0) deps.out(`次のコンテナは停止しているため、中の hook を削除できません。先に起動してください: ${stopped.join(", ")}`);
}

/** 常駐が終わるのを待つ。終わらなければ、そのプロセスの ID */
async function waitServiceEnd(deps: RemovalStepsDeps): Promise<number | null> {
  const limit = deps.now() + SERVICE_END_MS;
  for (;;) {
    const pid = await lockOwner(deps.dir);
    if (pid === null || deps.now() >= limit) return pid;
    await deps.wait(SERVICE_POLL_MS);
  }
}

/** 消して、残ったものの名前を返す */
async function removeAll(deps: RemovalStepsDeps, hooked: readonly Hooked[]): Promise<string[]> {
  const left: string[] = [];
  for (const { dockerId, containerId, name, running } of hooked) {
    const removed = running ? await deps.docker(detachArgs(dockerId, containerId), { timeoutMs: SHORT_MS }).catch(() => null) : null;
    if (removed?.code !== 0) left.push(`${name} の中の hook`);
  }
  for (let i = 0; i < REMOVE_TRIES; i += 1) {
    const found = await readInventory(deps);
    if (found !== null) await removeResources(deps, found);
  }
  const after = await readInventory(deps);
  left.push(...(after === null ? ["Docker を呼べないため、コンテナとボリュームを確認できません"] : namesOf(after)));
  await deps.reserve.release().catch(() => undefined);
  if (await deps.reserve.verified()) left.push("ディスクの予備");
  return left;
}

/** 登録の解除をサーバーに頼む。解除した後の要求は 401 machine_deleted なので、送り直してこれが返っても解除できている */
export async function deleteRegistration(ctx: ClientContext, wait: (ms: number) => Promise<void>): Promise<boolean> {
  for (let i = 0; i < DELETE_TRIES; i += 1) {
    if (i > 0) await wait(DELETE_RETRY_MS);
    // 端末キーで署名できない PC も、削除は進める
    // 断られても、ここでは何もしない: 決めた回数まで送り直し、解除できなければ偽を返して、呼び手がフロントでの切り離しを案内する
    const result = await sendSigned("registrations/delete", {}, ctx, () => undefined).catch(() => null);
    if (result === null) return false;
    if (result.kind === "ok" || (result.kind === "stopped" && result.reason === "machine_deleted")) return true;
  }
  return false;
}

type Removed = { readonly isRemoved: boolean; readonly isDeregistered: boolean };

/** 登録を解除してから、nd-factory のものを PC から消し、残っていないことを確かめる。解除できなくても削除は進める */
async function removeMachine(deps: RemovalStepsDeps, hooked: readonly Hooked[]): Promise<Removed> {
  const again = "直してから、もう一度 detach を実行してください（残りだけを削除します）";
  const isDeregistered = await deps.deleteRegistration();
  const unfinished: Removed = { isRemoved: false, isDeregistered };
  // 消している間に作り直さないよう、常駐から消す
  if (!(await deps.removeService())) return unfinished;
  const pid = await waitServiceEnd(deps);
  if (pid !== null) {
    deps.out(`nd ランタイムがまだ動いています（プロセス ${pid}）。run を直接実行しているときは、止めてください。${again}`);
    return unfinished;
  }
  const left = await removeAll(deps, hooked);
  if ((await readTextOrNull(deps.serviceFile)) !== null) left.push(deps.serviceFile);
  if (left.length > 0) {
    deps.out(`削除できずに残ったものがあります:\n${left.map((name) => `  - ${plain(name)}`).join("\n")}`);
    deps.out(`端末キーと登録の記録（${deps.dir}）は、続きを行えるように残しました。${again}`);
    return unfinished;
  }
  await rm(deps.dir, { recursive: true, force: true });
  return { isRemoved: true, isDeregistered };
}

const DETACHED = "切り離しました。このPC に nd-factory のものは残っていません";
const STILL_REGISTERED = "サーバーで登録を解除できませんでした。フロントの所有PC で、このPC がオフラインになってから「このPC を切り離す」を押してください";

export async function detachMachine(deps: DetachDeps): Promise<number> {
  if (!deps.interactive) {
    deps.out("detach は、残っている変更の扱いを 1 つずつ選ぶので、端末で実行してください。何も変更していません");
    return 1;
  }
  if (!isStateDir(deps.dir)) {
    deps.out(`状態ディレクトリの場所が想定と違うため、中止しました: ${deps.dir}`);
    return 1;
  }
  const release = await acquireLock(deps.dir, { name: DETACH_LOCK }).catch(() => null);
  if (release === null) {
    deps.out("フロントからの切り離しを行っている途中です。終わるのを待ってから、もう一度 detach を実行してください");
    return 1;
  }
  try {
    return await detachByHand(deps);
  } finally {
    await release();
  }
}

async function detachByHand(deps: DetachDeps): Promise<number> {
  const canceled = (): number => {
    deps.out("切り離しを中止しました。何も削除していません。このPC は休ませたままです。戻すには start を実行してください");
    return 1;
  };
  if ((await stopMachine({ ...deps, reserveReady: deps.reserve.verified }, { force: false })) !== 0) return canceled();

  const settled = new Map<string, { digest: string; choice: LeftoverChoice }>();
  const record = await readDetachRecord(deps.dir);
  const choices = (await readState(deps.dir))?.dev_container_choices ?? [];
  let hooked: Hooked[] = [];
  for (let ready = false; !ready; ) {
    if ((await settleLeftovers(deps, settled, record)) === "stopped") return canceled();
    const found = await readInventory(deps);
    if (found === null) {
      deps.out("Docker を呼べないため、削除するものを確認できません");
      return canceled();
    }
    hooked = await hookedContainers(deps, choices);
    await showPlan(deps, found, hooked);
    const answer = (await deps.ask("削除しますか? [y/N] ")).trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") return canceled();
    // 確認を待つ間に変わっていれば、一覧に戻る
    ready = await isUnchanged(deps, settled);
    if (!ready) deps.out("確認している間に、残っている変更が変わりました。何も削除していません");
  }

  const { isRemoved, isDeregistered } = await removeMachine(deps, hooked);
  if (isRemoved) deps.out(DETACHED);
  if (!isDeregistered) deps.out(STILL_REGISTERED);
  return isRemoved ? 0 : 1;
}

export type RemovalDeps = RemovalStepsDeps & {
  exportRoot: string;
  /** 端末が無いので、終わりを PC の OS の通知で知らせる */
  notify: OsNotifier;
  /** 消すのをやめて、常駐サービスを起こし直す */
  restartService: () => Promise<unknown>;
};

/**
 * フロントからの切り離しの残り。常駐が残し終えて書いた控えがあるときだけ消す。常駐とは別のプロセスで動き、常駐サービスを消した後も最後まで進む。
 * 途中で PC が落ちても、次に起きた常駐がこれを起こし直す。落ちていた間に変わっているかもしれないので、消す前にもう一度数える
 */
export async function finishDetach(deps: RemovalDeps): Promise<number> {
  if (!isStateDir(deps.dir)) return 1;
  const release = await acquireLock(deps.dir, { name: DETACH_LOCK }).catch(() => null);
  if (release === null) return 1;
  try {
    const lines: string[] = [];
    // 消すと読めなくなるので、先に見る
    const isExported = (await readDetachRecord(deps.dir))?.settled.some(({ choice }) => choice === "export") === true;
    const removed = await removeSettled({ ...deps, out: (line) => void lines.push(line) });
    if (removed === null) return 1;
    const { isRemoved, isDeregistered } = removed;
    const result = isRemoved ? `${DETACHED}${isExported ? `。書き出したフォルダは ${deps.exportRoot} です` : ""}` : `切り離しを終えられませんでした。ターミナルで nd-runtime detach を実行すると、残りを削除できます。${lines[0] ?? ""}`;
    await deps.notify("nd-factory", isDeregistered ? result : `${result}。${STILL_REGISTERED}`);
    return isRemoved ? 0 : 1;
  } finally {
    await release();
  }
}

/** 控えのとおりに残し終えたままなら消す。戻したか中身が変わっていれば、消さずに常駐へ返して null */
async function removeSettled(deps: RemovalDeps): Promise<Removed | null> {
  const record = await readDetachRecord(deps.dir);
  const mark = await readStopMark(deps.dir).catch(() => null);
  if (record?.stage !== "removing" || mark?.phase !== "stopped") {
    await deps.restartService();
    return null;
  }
  let items = await readLeftovers(deps);
  for (let i = 1; items === null && i < DOCKER_TRIES; i += 1) {
    await deps.wait(DOCKER_RETRY_MS);
    items = await readLeftovers(deps);
  }
  if (items === null) {
    deps.out("Docker を呼べません");
    // 登録の解除はまだ頼んでいない。もう一度打つ detach が頼む
    return { isRemoved: false, isDeregistered: true };
  }
  if (items.some((item) => settledChoice(record, item) === undefined)) {
    // 常駐が、答えと照らし直して一覧を送り直す
    await writeDetachRecord(deps.dir, { ...record, stage: "saving" });
    await deps.restartService();
    return null;
  }
  return await removeMachine(deps, await hookedContainers(deps, (await readState(deps.dir))?.dev_container_choices ?? []));
}
