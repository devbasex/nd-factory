import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type ChangesDeps, choicesOf, exportLeftover, type Leftover, type LeftoverChoice, pushLeftover, readLeftovers, type Saved } from "./detach-changes.ts";
import { type Inventory, measureResources, namesOf, readInventory, removeResources } from "./detach-removal.ts";
import { detachArgs } from "./dev-container-relay.ts";
import { isStateDir } from "./install.ts";
import { type PcStopDeps, stopMachine } from "./pc-stops.ts";
import type { Reserve } from "./storage-reserve.ts";
import { type DevContainerChoice, lockOwner, readState, readTextOrNull } from "./state.ts";

// `detach`: PC を nd-factory から切り離す（docs/nd-factory/pc-stop.md の「切り離す」）。
// 休ませるのと同じ順で止め、残っている変更の残し方をすべて選んで済ませ、1 回だけ確認してから消し、残っていないことを確かめる。
// 選んでいないものが 1 つでもあれば、消すコマンドを打たない

const SHORT_MS = 60_000;
/** 常駐サービスを消した後に、常駐のプロセスが終わるのを待つ長さ */
const SERVICE_END_MS = 30_000;
const SERVICE_POLL_MS = 500;
/** 土台のイメージは、上に重ねたものを消した後でないと消えないことがあるので、もう 1 回試す */
const REMOVE_TRIES = 2;

export type DetachDeps = Omit<PcStopDeps, "disableService" | "enableService" | "reserveReady"> & {
  /** 端末で人が答えられるか */
  interactive: boolean;
  ask: (question: string) => Promise<string>;
  /** 書き出すフォルダの置き場（`~/nd-factory-export`） */
  exportRoot: string;
  /** push するブランチの名前に入れる、PC の名前 */
  pcName: string;
  reserve: Pick<Reserve, "release" | "verified">;
  /** 常駐サービスの設定のファイル */
  serviceFile: string;
  /** PC の hook と常駐サービスを消す。失敗したら理由を出して偽 */
  removeService: () => Promise<boolean>;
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
async function choose(deps: DetachDeps, items: readonly Leftover[], settled: Settled): Promise<ReadonlyMap<Leftover, LeftoverChoice> | null> {
  const chosen = new Map<Leftover, LeftoverChoice>();
  const pending = items.filter((item) => !isSettled(settled, item));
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
async function carryOut(deps: DetachDeps, item: Leftover, choice: LeftoverChoice, count: number): Promise<Saved> {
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
async function settleLeftovers(deps: DetachDeps, settled: Map<string, { digest: string; choice: LeftoverChoice }>): Promise<"settled" | "stopped"> {
  let count = 0;
  for (;;) {
    const items = await readLeftovers(deps);
    if (items === null) {
      deps.out("Docker を呼べないため、残っている変更を数えられません");
      return "stopped";
    }
    showLeftovers(deps, items, settled);
    const chosen = await choose(deps, items, settled);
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
async function hookedContainers(deps: DetachDeps, choices: readonly DevContainerChoice[]): Promise<Hooked[]> {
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
async function waitServiceEnd(deps: DetachDeps): Promise<number | null> {
  const limit = deps.now() + SERVICE_END_MS;
  for (;;) {
    const pid = await lockOwner(deps.dir);
    if (pid === null || deps.now() >= limit) return pid;
    await deps.wait(SERVICE_POLL_MS);
  }
}

/** 消して、残ったものの名前を返す */
async function removeAll(deps: DetachDeps, hooked: readonly Hooked[]): Promise<string[]> {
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

export async function detachMachine(deps: DetachDeps): Promise<number> {
  if (!deps.interactive) {
    deps.out("detach は、残っている変更の扱いを 1 つずつ選ぶので、端末で実行してください。何も変更していません");
    return 1;
  }
  if (!isStateDir(deps.dir)) {
    deps.out(`状態ディレクトリの場所が想定と違うため、中止しました: ${deps.dir}`);
    return 1;
  }
  const canceled = (): number => {
    deps.out("切り離しを中止しました。何も削除していません。このPC は休ませたままです。戻すには start を実行してください");
    return 1;
  };
  if ((await stopMachine({ ...deps, reserveReady: deps.reserve.verified }, { force: false })) !== 0) return canceled();

  const settled = new Map<string, { digest: string; choice: LeftoverChoice }>();
  const choices = (await readState(deps.dir))?.dev_container_choices ?? [];
  let hooked: Hooked[] = [];
  for (let ready = false; !ready; ) {
    if ((await settleLeftovers(deps, settled)) === "stopped") return canceled();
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

  // 消している間に作り直さないよう、常駐から消す
  const again = "直してから、もう一度 detach を実行してください（残りだけを削除します）";
  if (!(await deps.removeService())) return 1;
  const pid = await waitServiceEnd(deps);
  if (pid !== null) {
    deps.out(`nd ランタイムがまだ動いています（プロセス ${pid}）。run を直接実行しているときは、止めてください。${again}`);
    return 1;
  }
  const left = await removeAll(deps, hooked);
  if ((await readTextOrNull(deps.serviceFile)) !== null) left.push(deps.serviceFile);
  if (left.length > 0) {
    deps.out(`削除できずに残ったものがあります:\n${left.map((name) => `  - ${plain(name)}`).join("\n")}`);
    deps.out(`端末キーと登録の記録（${deps.dir}）は、続きを行えるように残しました。${again}`);
    return 1;
  }
  await rm(deps.dir, { recursive: true, force: true });
  deps.out("切り離しました。このPC に nd-factory のものは残っていません");
  deps.out("フロントの所有PC で、このPC の登録を解除してください");
  return 0;
}
