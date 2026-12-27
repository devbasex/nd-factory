import { z } from "zod";
import { secretShapeIn } from "./secret-shapes.ts";

// 環境定義（主リポジトリの .ndf/local-env.json。docs/nd-factory/local-environment.md の「受ける定義の形」）の検査。
// 形の正本は NDF（contracts/schemas/ndf-settings/local-env.schema.json）が持ち、ここは受けてよい項目だけを読む。
// 食い違いは、NDF の見本を読む NDF の契約の照合（tools/checks/src/ndf-contract-check.ts）が見つける

/** メモリの上限を省いたときの値（MB） */
const MEMORY_MB_DEFAULT = 512;

const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/);
// 制御文字を含むパスは受けない
/* eslint-disable no-control-regex */
const INSIDE = /^\/[^:\x00-\x1f]*[^/:\x00-\x1f]$/;
const RELATIVE = /^[^/\x00-\x1f][^\x00-\x1f]*$/;
/* eslint-enable no-control-regex */
/** 受けないパス（カーネルと OS の置き場、`.`・`..`・空の区切り） */
const INSIDE_DENIED = /^\/(?:proc|sys|dev|run|var\/run)(?:\/|$)|\/\/|(?:^|\/)\.\.?(?:\/|$)/;
/** コンテナの中の絶対パス。`:` を受けないので、`docker run --volume <名前>:<パス>` に続きの項目を足せない */
const inside = z.string().refine((path) => INSIDE.test(path) && !INSIDE_DENIED.test(path));
/** リポジトリの中の相対パス */
const relative = z.string().refine((path) => RELATIVE.test(path) && !/(?:^|\/)\.\.(?:\/|$)/.test(path));
/** 子プロセスへ渡せる文字列（NUL を含まない） */
const argument = z.string().refine((text) => !text.includes("\0"));

const service = z
  .strictObject({
    image: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/).optional(),
    dockerfile: relative.optional(),
    command: z.array(argument).min(1).optional(),
    port: z.int().min(1).max(65_535).optional(),
    env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), argument).default({}),
    volumes: z.record(name, inside).default({}),
    caches: z.record(name, inside).default({}),
    code: inside.optional(),
    memory_mb: z.int().min(64).max(4096).default(MEMORY_MB_DEFAULT),
    needs: z.array(name).refine((needs) => new Set(needs).size === needs.length).default([]),
  })
  .refine(({ image, dockerfile }) => (image === undefined) !== (dockerfile === undefined));
const definition = z.strictObject({
  version: z.literal(1),
  open: name,
  services: z.record(name, service).refine((services) => Object.keys(services).length > 0),
});

export type LocalEnvService = z.infer<typeof service>;
export type LocalEnvDefinition = z.infer<typeof definition>;

/**
 * 受けない理由。unknown は知らない項目、invalid は値の形、reference は `port` を持つサービスを指していない、cycle は `needs` の輪、
 * overlap は 1 つのサービスの中で名前かパスが重なる、secret は秘密の形の値
 */
export type LocalEnvViolation = { readonly path: string; readonly rule: "unknown" | "invalid" | "reference" | "cycle" | "overlap" | "secret" };
export type LocalEnvParsed = { readonly ok: true; readonly definition: LocalEnvDefinition } | { readonly ok: false; readonly violations: readonly LocalEnvViolation[] };

type Services = LocalEnvDefinition["services"];
const hasPort = (services: Services, target: string): boolean => Object.hasOwn(services, target) && services[target]?.port !== undefined;

/** `needs` の順に並べた、起こす順。輪になっていれば null */
export function localEnvStartOrder(services: Services): readonly string[] | null {
  const order: string[] = [];
  let rest = Object.keys(services);
  while (rest.length > 0) {
    const ready = rest.filter((key) => services[key]!.needs.every((need) => order.includes(need)));
    if (ready.length === 0) return null;
    order.push(...ready);
    rest = rest.filter((key) => !ready.includes(key));
  }
  return order;
}

/** 参照の誤り。無い相手を指していれば、輪かどうかは見ない */
function referenceViolations({ open, services }: LocalEnvDefinition): LocalEnvViolation[] {
  const wrong: LocalEnvViolation[] = Object.entries(services).flatMap(([key, { needs }]) =>
    needs.filter((need) => !hasPort(services, need)).map((need) => ({ path: `services.${key}.needs.${need}`, rule: "reference" as const })),
  );
  if (!hasPort(services, open)) wrong.push({ path: "open", rule: "reference" });
  return wrong.length === 0 && localEnvStartOrder(services) === null ? [{ path: "services", rule: "cycle" }] : wrong;
}

/** 残すデータと作り直せるものを分けられるよう、名前とパスの重なりを受けない */
function overlaps({ volumes, caches, code }: LocalEnvService): boolean {
  const paths = [...Object.values(volumes), ...Object.values(caches), ...(code === undefined ? [] : [code])];
  return new Set(paths).size !== paths.length || Object.keys(volumes).some((key) => Object.hasOwn(caches, key));
}

/** 資格情報を埋めた URL の、利用者・パスワード・ホストの並び */
const URL_LOGIN = /:\/\/([^/\s:@]+):([^/\s@]+)@([^/\s?#]*)/g;
/** 秘密の形の値か。検証環境の中のサービスだけを指す URL（`postgres://postgres:example@db:5432/app`）は、作り物の値なので受ける */
function isSecretValue(value: string, services: Services): boolean {
  const masked = value.replace(URL_LOGIN, (whole, user: string, password: string, hosts: string) =>
    hosts.split(",").every((host) => Object.hasOwn(services, host.replace(/:\d+$/, ""))) ? `://${user} ${password} ${hosts}` : whole,
  );
  return secretShapeIn(masked) !== null;
}

function serviceViolations(services: Services): LocalEnvViolation[] {
  return Object.entries(services).flatMap(([key, found]) => [
    ...(overlaps(found) ? [{ path: `services.${key}`, rule: "overlap" as const }] : []),
    ...Object.entries(found.env)
      .filter(([, value]) => isSecretValue(value, services))
      .map(([variable]) => ({ path: `services.${key}.env.${variable}`, rule: "secret" as const })),
  ]);
}

/** 読んだ JSON を環境定義にする。1 つでも外れれば受けず、外れた所を並べる。値は理由に載せない */
export function parseLocalEnvDefinition(value: unknown): LocalEnvParsed {
  const parsed = definition.safeParse(value);
  if (!parsed.success) {
    const violations = parsed.error.issues.flatMap((issue): LocalEnvViolation[] =>
      issue.code === "unrecognized_keys" ? issue.keys.map((key) => ({ path: [...issue.path, key].join("."), rule: "unknown" })) : [{ path: issue.path.join("."), rule: "invalid" }],
    );
    return { ok: false, violations };
  }
  const violations = [...referenceViolations(parsed.data), ...serviceViolations(parsed.data.services)];
  return violations.length === 0 ? { ok: true, definition: parsed.data } : { ok: false, violations };
}
