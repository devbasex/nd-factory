import type { LocalEnvService } from "@nd-factory/contracts/local-env-definition";
import { type SessionDockerfileRule, sessionDockerfileViolations } from "@nd-factory/core/session-dockerfile";
import { z } from "zod";
import type { CommandRunner, PipeRunner } from "../command.ts";
import { LONG_MS, SHORT_MS, START_MS } from "../session-containers.ts";
import { type CodeSource, CONTEXT_DOCKERFILE, contextRunArgs, readDockerfile } from "./code.ts";
import { checked, envLabel, guardArgs, LocalEnvFailure } from "./containers.ts";

// アプリと受付のイメージの用意（docs/nd-factory/local-environment.md の「イメージの組み立て」）

/** プロジェクトのイメージの検査のうち、当てるもの。元のイメージはアプリが決めるので、FROM を共通のイメージに限る検査は当てない */
const DOCKERFILE_RULES: ReadonlySet<SessionDockerfileRule> = new Set(["syntax", "secret", "too_large"]);

export type ImageDeps = { readonly docker: CommandRunner; readonly pipe: PipeRunner };
export type LocalEnvImage = {
  readonly image: string;
  /** 取る前にこの PC に無かったので取ったか、組み立てた。片付けで消してよいのは、これが真のものだけ */
  readonly added: boolean;
};

/** イメージが無ければ取る */
export async function pullImage(docker: CommandRunner, image: string): Promise<LocalEnvImage> {
  if ((await docker(["image", "inspect", "--format", "{{.Id}}", image], { timeoutMs: SHORT_MS })).code === 0) return { image, added: false };
  checked(await docker(["pull", "--quiet", image], { timeoutMs: LONG_MS }), "image_failed");
  return { image, added: true };
}

/** 組み立てたイメージのタグ */
const builtTag = (env: string, service: string): string => `nd-local-env/${env}:${service}`;

/** 組み立ては、PC で 1 つずつ行う */
let building: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const next = building.then(work);
  building = next.catch(() => undefined);
  return next;
}

/** リポジトリの Dockerfile を検査し、文脈を標準入力で渡して組み立てる。秘密・SSH・追加の権限は渡さない */
async function buildImage({ docker, pipe }: ImageDeps, env: string, service: string, dockerfile: string, source: CodeSource): Promise<LocalEnvImage> {
  const text = await readDockerfile(docker, source, dockerfile);
  const violations = sessionDockerfileViolations(text).filter(({ rule }) => DOCKERFILE_RULES.has(rule));
  if (violations.length > 0) throw new LocalEnvFailure("dockerfile", violations.map(({ line, rule }) => `${dockerfile}:${line}: ${rule}`));
  const image = builtTag(env, service);
  const build = ["build", "--tag", image, ...envLabel(env), "--file", CONTEXT_DOCKERFILE, "-"];
  const { from, to } = await oneAtATime(() => pipe(contextRunArgs(source), build, { input: text, timeoutMs: LONG_MS }));
  checked(from, "copy_failed");
  checked(to, "image_failed");
  return { image, added: true };
}

/** サービスのイメージを用意する。組み立てるものは、写す元があれば毎回組み立て（変わっていなければキャッシュで済む）、無ければ前に組み立てたものを使う */
export async function ensureServiceImage(deps: ImageDeps, env: string, service: string, { image, dockerfile }: LocalEnvService, source: CodeSource | null): Promise<LocalEnvImage> {
  if (image !== undefined) return await pullImage(deps.docker, image);
  if (dockerfile !== undefined && source !== null) return await buildImage(deps, env, service, dockerfile, source);
  const tag = builtTag(env, service);
  checked(await deps.docker(["image", "inspect", "--format", "{{.Id}}", tag], { timeoutMs: SHORT_MS }), "image_failed");
  return { image: tag, added: true };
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
