import type { LocalEnvDefinition, LocalEnvService } from "@nd-factory/contracts/local-env-definition";
import { type SessionDockerfileRule, sessionDockerfileViolations } from "@nd-factory/core/session-dockerfile";
import { z } from "zod";
import type { CommandRunner, PipeRunner } from "../command.ts";
import { LONG_MS, SHORT_MS, START_MS } from "../session-containers.ts";
import { type CodeSource, CONTEXT_DOCKERFILE, contextRunArgs, readDockerfile } from "./code.ts";
import { checked, envLabel, guardArgs, linesOf, LocalEnvFailure } from "./containers.ts";
import { GATE_IMAGE } from "./gate.ts";
import { imageTotalBytes, readUsage } from "./usage.ts";

// アプリと受付のイメージの用意（docs/nd-factory/local-environment.md の「イメージの組み立て」）

/** プロジェクトのイメージの検査のうち、当てるもの。元のイメージはアプリが決めるので、FROM を共通のイメージに限る検査は当てない */
const DOCKERFILE_RULES: ReadonlySet<SessionDockerfileRule> = new Set(["syntax", "secret", "too_large"]);

export type ImageDeps = {
  readonly docker: CommandRunner;
  readonly pipe: PipeRunner;
  /** 取る前にこの PC に無かったので取ったか、組み立てた。片付けで消してよいのは、これで知らせたものだけ */
  readonly onImageAdded: (image: { readonly ref: string; readonly id: string }) => Promise<void>;
};

/** イメージの ID。この PC に無ければ null。Docker が答えないだけのときは、無いとみなさずに投げる（元からあったイメージを、取ったものと取り違えない） */
export async function imageId(docker: CommandRunner, image: string): Promise<string | null> {
  const found = await docker(["image", "inspect", "--format", "{{.Id}}", image], { timeoutMs: SHORT_MS });
  if (found.code !== 0 && /no such image/i.test(found.stderr)) return null;
  return checked(found, "docker_failed").stdout.trim();
}

async function noteAdded({ docker, onImageAdded }: ImageDeps, ref: string): Promise<string> {
  const id = await imageId(docker, ref);
  if (id !== null) await onImageAdded({ ref, id });
  return ref;
}

/** イメージが無ければ取る */
export async function pullImage(deps: ImageDeps, image: string): Promise<string> {
  if ((await imageId(deps.docker, image)) !== null) return image;
  checked(await deps.docker(["pull", "--quiet", image], { timeoutMs: LONG_MS }), "image_failed");
  return await noteAdded(deps, image);
}

const BUILT_PREFIX = "nd-local-env/";
/** 組み立てたイメージのタグ */
const builtTag = (env: string, service: string): string => `${BUILT_PREFIX}${env}:${service}`;
/** 組み立てたイメージなら、その検証環境の名前。取ったものなら null */
export const builtFor = (ref: string): string | null => (ref.startsWith(BUILT_PREFIX) ? ref.slice(BUILT_PREFIX.length).split(":")[0]! : null);

/** 検証環境が使うイメージ */
export const imageRefs = (env: string, services: LocalEnvDefinition["services"]): readonly string[] => [...new Set([GATE_IMAGE, ...Object.entries(services).map(([name, { image }]) => image ?? builtTag(env, name))])];

/** 組み立ては、PC で 1 つずつ行う */
let building: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const next = building.then(work);
  building = next.catch(() => undefined);
  return next;
}

/** リポジトリの Dockerfile を検査し、文脈を標準入力で渡して組み立てる。秘密・SSH・追加の権限は渡さない */
async function buildImage(deps: ImageDeps, env: string, service: string, dockerfile: string, source: CodeSource): Promise<string> {
  const { docker, pipe } = deps;
  const text = await readDockerfile(docker, source, dockerfile);
  const violations = sessionDockerfileViolations(text).filter(({ rule }) => DOCKERFILE_RULES.has(rule));
  if (violations.length > 0) throw new LocalEnvFailure("dockerfile", violations.map(({ line, rule }) => `${dockerfile}:${line}: ${rule}`));
  const image = builtTag(env, service);
  const build = ["build", "--tag", image, ...envLabel(env), "--file", CONTEXT_DOCKERFILE, "-"];
  const { from, to } = await oneAtATime(() => pipe(contextRunArgs(source), build, { input: text, timeoutMs: LONG_MS }));
  checked(from, "copy_failed");
  checked(to, "image_failed");
  return await noteAdded(deps, image);
}

/** サービスのイメージを用意する。組み立てるものは、写す元があれば毎回組み立て（変わっていなければキャッシュで済む）、無ければ前に組み立てたものを使う */
export async function ensureServiceImage(deps: ImageDeps, env: string, service: string, { image, dockerfile }: LocalEnvService, source: CodeSource | null): Promise<string> {
  if (image !== undefined) return await pullImage(deps, image);
  if (dockerfile !== undefined && source !== null) return await buildImage(deps, env, service, dockerfile, source);
  const tag = builtTag(env, service);
  checked(await deps.docker(["image", "inspect", "--format", "{{.Id}}", tag], { timeoutMs: SHORT_MS }), "image_failed");
  return tag;
}

/** 1 つの検証環境のイメージの合計の上限（バイト） */
const IMAGES_BYTES_MAX = 10_000_000_000;
/** イメージの合計が上限を超えれば投げる */
export async function checkImageSize(docker: CommandRunner, images: readonly string[]): Promise<void> {
  const listed = checked(await docker(["image", "inspect", "--format", "{{.Id}} {{.Size}}", ...images], { timeoutMs: SHORT_MS }), "docker_failed");
  const sizes = new Map(linesOf(listed).map((line) => line.split(" ") as [string, string]));
  // 層の重なりを数えない合計で収まれば、重いボリュームの測定を待たせない
  if ([...sizes.values()].reduce((sum, size) => sum + Number(size), 0) <= IMAGES_BYTES_MAX) return;
  const total = imageTotalBytes(await readUsage(docker), new Set(sizes.keys()));
  if (total > IMAGES_BYTES_MAX) throw new LocalEnvFailure("images_too_large", [], { now: Math.ceil(total / 1e8) / 10, limit: IMAGES_BYTES_MAX / 1e9, unit: "GB", reduce: "shrink" });
}

const imageConfig = z.object({ Volumes: z.record(z.string(), z.unknown()).nullish(), User: z.string().nullish() });
export type ImageFacts = { readonly volumes: readonly string[]; readonly user: string };
/** イメージが `VOLUME` で宣言するパスと、`USER` */
export async function imageFacts(docker: CommandRunner, image: string): Promise<ImageFacts> {
  const found = checked(await docker(["image", "inspect", "--format", "{{json .Config}}", image], { timeoutMs: SHORT_MS }), "image_failed");
  const { Volumes, User } = imageConfig.parse(JSON.parse(found.stdout));
  return { volumes: Object.keys(Volumes ?? {}), user: User ?? "" };
}

/** イメージが宣言し、環境定義の `volumes`・`caches` のどちらにも無いパス。そのまま起こすと、Docker が名前の無いボリュームを作り、データの行き先が分からなくなる */
export function undeclaredVolumes({ volumes }: ImageFacts, service: LocalEnvService): readonly string[] {
  const declared = new Set([...Object.values(service.volumes), ...Object.values(service.caches)]);
  return volumes.filter((path) => !declared.has(path.replace(/(?<=.)\/+$/, "")));
}

/** イメージの利用者の `<uid>:<gid>`。名前なら、イメージの中で引く */
export async function imageOwner(docker: CommandRunner, image: string, { user }: ImageFacts): Promise<string> {
  if (/^(?:|0|root)(?::(?:0|root))?$/.test(user)) return "0:0";
  const read = await docker(["run", "--rm", "--network", "none", ...guardArgs(64, 64), "--entrypoint", "sh", image, "-c", 'echo "$(id -u):$(id -g)"'], { timeoutMs: START_MS });
  const owner = checked(read, "image_failed").stdout.trim();
  if (!/^\d+:\d+$/.test(owner)) throw new LocalEnvFailure("image_failed", [`USER ${user}`]);
  return owner;
}
