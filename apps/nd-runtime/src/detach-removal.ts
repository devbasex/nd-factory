import type { CommandResult, CommandRunner } from "./command.ts";
import { PROJECT_IMAGE_NAME } from "./project-image.ts";
import { FORMER_COLLECTOR_IMAGE, LABEL, RELAY_VOLUME } from "./session-containers.ts";
import { COLLECTOR_IMAGE, parsePublishedImage, PUBLISHED_SESSION_IMAGE, SESSION_IMAGE_LABEL, SESSION_IMAGE_NAMES } from "./session-image.ts";
import { parseDockerSize } from "./docker-size.ts";
import { judgeNames } from "./storage-asks.ts";

// PC を切り離すときに消す、nd-factory の Docker の資源（docs/nd-factory/pc-stop.md の「消すもの・消さないもの」）。
// このPC の登録のラベルと決まった名前だけで選び、全体の掃除（prune）は打たない。コンテナもイメージも --force を付けずに消し、使われているものは残す

const SHORT_MS = 60_000;
const SIZE_MS = 2 * 60_000;
const REMOVE_MS = 10 * 60_000;
const MACHINE = `${LABEL}.machine`;

export type Resources = {
  readonly containers: readonly { readonly id: string; readonly name: string }[];
  readonly volumes: readonly string[];
  /** 消すときに渡す名前（名前の外れたものは ID） */
  readonly images: readonly string[];
};

export type Inventory = Resources & {
  /** 同じ Docker にある、別の登録のコンテナとボリューム。あれば、共有しているもの（イメージ・会話の受け渡し）を消さない */
  readonly others: readonly string[];
  /** 会話の受け渡しのボリュームを使っている、利用者のコンテナ。ある間は、ボリュームを消せない */
  readonly relayUsers: readonly string[];
  /** 消さない、利用者のコンテナの数 */
  readonly kept: number;
};

export type RemovalDeps = {
  readonly machineId: string;
  readonly collectorName: string;
  readonly docker: CommandRunner;
};

const rows = (stdout: string): string[][] => stdout.split("\n").filter((line) => line !== "").map((line) => line.split("\t"));

/** 消すものを探す。Docker を呼べなければ null */
export async function readInventory(deps: RemovalDeps): Promise<Inventory | null> {
  const run = async (args: readonly string[]): Promise<CommandResult | null> => await deps.docker(args, { timeoutMs: SHORT_MS }).catch(() => null);
  const label = `{{.Label "${MACHINE}"}}`;
  const containers = await run(["ps", "--all", "--no-trunc", "--format", `{{.ID}}\t{{.Names}}\t${label}`]);
  const volumes = await run(["volume", "ls", "--format", `{{.Name}}\t${label}`]);
  const images = await run(["image", "ls", "--filter", `label=${SESSION_IMAGE_LABEL}`, "--format", "{{.ID}}\t{{.Repository}}\t{{.Tag}}"]);
  const relayed = await run(["ps", "--all", "--no-trunc", "--filter", `volume=${RELAY_VOLUME}`, "--format", "{{.ID}}\t{{.Names}}\t{{.Image}}"]);
  if (containers?.code !== 0 || volumes?.code !== 0 || images?.code !== 0 || relayed?.code !== 0) return null;

  const allContainers = rows(containers.stdout).map(([id = "", name = "", machine = ""]) => ({ id, name, machine }));
  const allVolumes = rows(volumes.stdout).map(([name = "", machine = ""]) => ({ name, machine }));
  const isOther = ({ machine }: { machine: string }): boolean => machine !== "" && machine !== deps.machineId;
  const others = [...allContainers.filter(isOther), ...allVolumes.filter(isOther)].map(({ name }) => name);
  const shared = others.length > 0;

  // 収集コンテナはラベルを持たない。名前と、nd ランタイムが使うイメージと、会話の受け渡しのボリュームがそろうものだけを自分のものとみなす
  const relayRows = rows(relayed.stdout).map(([id = "", name = "", image = ""]) => ({ id, name, image }));
  const collector = shared ? undefined : relayRows.find(({ name, image }) => name === deps.collectorName && (image === COLLECTOR_IMAGE || image === FORMER_COLLECTOR_IMAGE));
  const mine = allContainers.filter(({ id, machine }) => machine === deps.machineId || id === collector?.id).map(({ id, name }) => ({ id, name }));
  const mineIds = new Set(mine.map(({ id }) => id));

  const fixed = new Set<string>([judgeNames(deps.machineId).volume, ...(shared ? [] : [RELAY_VOLUME])]);
  const published = PUBLISHED_SESSION_IMAGE === null ? null : parsePublishedImage(PUBLISHED_SESSION_IMAGE);
  const imageNames = new Set<string>([...Object.values(SESSION_IMAGE_NAMES), PROJECT_IMAGE_NAME, ...(published === null ? [] : [published.repository])]);
  const ownImages = rows(images.stdout).flatMap(([id = "", repository = "", tag = ""]) => {
    // ラベルは、利用者がこのイメージから作ったイメージにも引き継がれる。別の名前の付いたものには触れない
    if (repository !== "<none>" && !imageNames.has(repository)) return [];
    return [repository === "<none>" || tag === "<none>" ? id : `${repository}:${tag}`];
  });

  return {
    containers: mine,
    volumes: allVolumes.filter(({ name, machine }) => machine === deps.machineId || (machine === "" && fixed.has(name))).map(({ name }) => name),
    images: shared ? [] : [...new Set(ownImages)],
    others,
    relayUsers: shared ? [] : relayRows.filter(({ id }) => !mineIds.has(id)).map(({ name }) => name),
    kept: allContainers.filter(({ id, machine }) => machine === "" && !mineIds.has(id)).length,
  };
}

/** 消すものの名前。1 つも残っていなければ空 */
export const namesOf = (r: Resources): string[] => [...r.containers.map(({ name }) => name), ...r.volumes, ...r.images];

/** 見つけたものだけを消す。消せたかは、もう一度探して確かめる */
export async function removeResources(deps: RemovalDeps, found: Resources): Promise<void> {
  const run = async (command: readonly string[], targets: readonly string[]): Promise<void> => {
    if (targets.length > 0) await deps.docker([...command, ...targets], { timeoutMs: REMOVE_MS }).catch(() => null);
  };
  // --volumes で消えるのは、コンテナと一緒にできた名前の無いボリュームだけである
  await run(["rm", "--volumes"], found.containers.map(({ id }) => id));
  await run(["volume", "rm"], found.volumes);
  await run(["image", "rm"], found.images);
}

type DiskUsage = { readonly Volumes?: readonly { readonly Name?: string; readonly Size?: string }[]; readonly Images?: readonly { readonly ID?: string; readonly Repository?: string; readonly Tag?: string; readonly UniqueSize?: string }[] };

/** 消すボリュームとイメージの大きさの合計（バイト）。イメージは、ほかと共有しない分だけを数える。測れなければ null */
export async function measureResources(deps: RemovalDeps, found: Resources): Promise<{ readonly volumes: number; readonly images: number } | null> {
  const usage = await deps.docker(["system", "df", "--verbose", "--format", "{{json .}}"], { timeoutMs: SIZE_MS }).catch(() => null);
  if (usage?.code !== 0) return null;
  try {
    const parsed = JSON.parse(usage.stdout) as DiskUsage;
    const sum = (sizes: readonly (string | undefined)[]): number => sizes.reduce((total, size) => total + (parseDockerSize(size ?? "") ?? 0), 0);
    const images = new Set(found.images);
    return {
      volumes: sum((parsed.Volumes ?? []).filter(({ Name = "" }) => found.volumes.includes(Name)).map(({ Size }) => Size)),
      images: sum((parsed.Images ?? []).filter(({ ID = "", Repository = "", Tag = "" }) => images.has(ID) || images.has(`${Repository}:${Tag}`)).map(({ UniqueSize }) => UniqueSize)),
    };
  } catch {
    return null;
  }
}
