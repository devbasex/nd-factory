import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { type MachineNdfChange, type NdfChangeResult, type NdfSettingResultsRequest, type NdfSettingsResponse } from "@nd-factory/contracts/machine-endpoint";
import { NDF_SETTING_VALUE_MAX, type NdfPcFileScope, ndfPcFileScope, type NdfSettingDefinition, type NdfSettingReading } from "@nd-factory/contracts/rows/local";
import { ndfSettingRefusal, sameNdfValue } from "@nd-factory/core/ndf-setting";
import { redact } from "@nd-factory/core/redact";
import { type ContainerSettings, isStaleWrite, type PcSettings, readContainerDefinitions, readContainerValue, readNdfSettings, type SettingsReceiver, type SettingsRunner, writeOutcomeOf } from "./ndf-settings.ts";
import { isErrno, writeFileAtomic } from "./state.ts";

// 画面で変えた ndf設定を PC のファイルかコンテナの NDF へ書き、PC の設定をコンテナの NDF へ渡す（docs/nd-factory/detail/ndf-settings.md の「正本と受け渡し」）。
// API が乗っ取られても書ける範囲が広がらないよう、自分で読んだ定義で照らす。PC のファイルは、書く前に、一時のコンテナの NDF に全体を受け取らせて確かめる

/** 値の無い設定のファイル */
const EMPTY = '{"version":1}\n';
/** 書く直前にファイルが変わっていたとき、読み直してやり直す回数 */
const WRITE_TRIES = 3;

type Data = Readonly<Record<string, unknown>>;
const isData = (value: unknown): value is Data => typeof value === "object" && value !== null && !Array.isArray(value);
const textOf = (data: Data): string => `${JSON.stringify(data, null, 2)}\n`;

/** 設定のファイルの中身。JSON のオブジェクトでなければ null */
function parse(text: string): Data | null {
  try {
    const data: unknown = JSON.parse(text);
    return isData(data) ? data : null;
  } catch {
    return null;
  }
}

function valueAt(data: unknown, at: readonly string[]): unknown {
  const [head, ...rest] = at;
  if (head === undefined) return data;
  return isData(data) && Object.hasOwn(data, head) ? valueAt(data[head], rest) : undefined;
}

/** `at` に `value` を置いた写し。undefined なら消し、空になった途中のオブジェクトも消す */
function withValue(data: Data, at: readonly string[], value: unknown): Data {
  const [head = "", ...rest] = at;
  const { [head]: below, ...others } = data;
  const next = rest.length === 0 ? value : withValue(isData(below) ? below : {}, rest, value);
  if (next === undefined || (value === undefined && isData(next) && Object.keys(next).length === 0)) return others;
  // 元のキーの並びを保つ
  return { ...data, [head]: next };
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    throw error;
  }
}

// ---- 画面で変えた値を書く ----

type Judged = Pick<NdfChangeResult, "state"> & Partial<Pick<NdfChangeResult, "current" | "text">>;

/** 今の値（無ければ undefined）を見て、書かずに終わる結果。書いてよければ null */
function judge(now: unknown, { value, expected }: Pick<MachineNdfChange, "value" | "expected">): Judged | null {
  // 前に書いた後、結果を送る前に起き直した
  if (sameNdfValue(now === undefined ? null : JSON.stringify(now), value)) return { state: "applied" };
  // 画面へは伏せた値を送っているので、同じ伏せ方をした値と比べる
  const shown = now === undefined ? null : JSON.stringify(redact(now));
  return sameNdfValue(shown, expected) ? null : { state: "conflict", current: shown === null || shown.length > NDF_SETTING_VALUE_MAX ? null : shown };
}

export type NdfSettingsWriter = {
  /** 受け取ったユーザーの設定と変更を、裏で 1 つずつ書く。今だけ書けなかったものは結果を出さず、サーバーが次の知らせで渡し直す。返る約束は、渡されたものをすべて試し終わると解ける */
  accept(given: Pick<NdfSettingsResponse, "user" | "changes">): Promise<void>;
  /** まだ送っていない結果。無ければ null */
  results(): NdfSettingResultsRequest | null;
  sent(request: NdfSettingResultsRequest): void;
  /** コンテナのスコープへ書いた回数。変わったら、そのコンテナを読み直す */
  writesOf(place: string): number;
};

export function createNdfSettingsWriter(deps: {
  readonly pathOf: (scope: NdfPcFileScope) => string;
  /** 一時のコンテナの NDF。イメージがまだ無ければ null */
  readonly runnerOf: (files: PcSettings) => Promise<SettingsRunner | null>;
  /** 動いているコンテナの NDF。動いていなければ null */
  readonly containerOf: (place: string) => Promise<ContainerSettings | null>;
  readonly onResult: () => void;
  readonly onProblem: () => void;
}): NdfSettingsWriter {
  type Given = Pick<NdfSettingsResponse, "user" | "changes">;
  let waiting: Given | null = null;
  let working: Promise<void> | null = null;
  const changed = new Map<string, NdfChangeResult>();
  const writes = new Map<string, number>();
  let received: NonNullable<NdfSettingResultsRequest["user"]> | null = null;

  /** 変えた後の全体を、NDF が受け取れるか。今だけ確かめられなければ null */
  const check = async (files: PcSettings): Promise<ReturnType<typeof writeOutcomeOf>> => {
    const run = await deps.runnerOf(files);
    return run === null ? null : writeOutcomeOf(await run("list"));
  };
  const save = async (scope: NdfPcFileScope, text: string): Promise<void> => {
    const path = deps.pathOf(scope);
    await mkdir(dirname(path), { recursive: true });
    await writeFileAtomic(path, text, 0o600);
  };

  const applyUser = async (user: NonNullable<Given["user"]>, definitionOf: (key: string) => NdfSettingDefinition | undefined): Promise<void> => {
    const done = (problem: string | null): void => {
      received = { version: user.version, problem };
      deps.onResult();
    };
    // この NDF が知らないキーは、NDF が使わないだけなので残す
    const refused = user.values.find(({ key, value }) => definitionOf(key) !== undefined && ndfSettingRefusal(definitionOf(key), "user", value) !== null);
    if (refused !== undefined) return done(refused.key);
    const text = textOf(user.values.reduce<Data>((data, { key, value }) => withValue(data, key.split("."), JSON.parse(value)), { version: 1 }));
    if ((await readText(deps.pathOf("user"))) !== text) {
      const outcome = await check({ user: text });
      if (outcome === null) return;
      if (outcome.refused !== null) return done(outcome.refused);
      await save("user", text);
    }
    done(null);
  };

  /** 変更 1 つを試し、結果が出れば送る。今だけ書けなければ、結果を出さない */
  const settle = async (change: MachineNdfChange, attempt: () => Promise<Judged | null>): Promise<void> => {
    const result = await attempt();
    if (result === null) return;
    changed.set(change.change_id, { change_id: change.change_id, current: null, text: "", ...result });
    deps.onResult();
  };

  const applyToPc = async (change: MachineNdfChange, definition: NdfSettingDefinition | undefined): Promise<Judged | null> => {
    const { key, value } = change;
    if (ndfSettingRefusal(definition, "pc", value) !== null) return { state: "failed" };
    const at = key.split(".");
    for (let tries = 0; tries < WRITE_TRIES; tries += 1) {
      const before = await readText(deps.pathOf("pc"));
      const data = parse(before ?? EMPTY);
      if (data === null) return { state: "failed", text: "pc.json" };
      const judged = judge(valueAt(data, at), change);
      if (judged !== null) return judged;
      const text = textOf(withValue(data, at, value === null ? undefined : JSON.parse(value)));
      const outcome = await check({ pc: text });
      if (outcome === null) return null;
      if (outcome.refused !== null) return { state: "failed", text: outcome.refused };
      // 確かめている間に PC で変わっていたら、読み直して判定からやり直す
      if ((await readText(deps.pathOf("pc"))) !== before) continue;
      await save("pc", text);
      return { state: "applied" };
    }
    return null;
  };

  const applyToContainer = async (change: MachineNdfChange, place: string): Promise<Judged | null> => {
    const { key, value } = change;
    const own = await deps.containerOf(place);
    if (own === null) return null;
    for (let tries = 0; tries < WRITE_TRIES; tries += 1) {
      const read = await readContainerValue(own, key);
      if (read === null) return null;
      if ("refused" in read) return { state: "failed", text: read.refused };
      const definitions = await readContainerDefinitions(own);
      if (definitions === null) return null;
      const definition = definitions.find((d) => d.key === key);
      if (ndfSettingRefusal(definition, "container", value) !== null) return { state: "failed" };
      const judged = judge(read.value, change);
      if (judged !== null) return judged;
      const written = await own.write(key, value === null || definition?.rule?.type !== "string" ? value : String(JSON.parse(value)), read.revision);
      // 読んだ後にコンテナで変わっていたら、読み直して判定からやり直す
      if (isStaleWrite(written)) continue;
      const outcome = writeOutcomeOf(written);
      if (outcome === null) return null;
      if (outcome.refused !== null) return { state: "failed", text: outcome.refused };
      writes.set(place, (writes.get(place) ?? 0) + 1);
      return { state: "applied" };
    }
    return null;
  };

  const apply = async ({ user, changes }: Given): Promise<void> => {
    // コンテナの変更は、一時のコンテナのイメージがまだ無くても書ける
    const toPc: MachineNdfChange[] = [];
    for (const change of changes) {
      const { place } = change;
      if (place === undefined) toPc.push(change);
      else await settle(change, () => applyToContainer(change, place)).catch(deps.onProblem);
    }
    if (user === null && toPc.length === 0) return;
    const run = await deps.runnerOf({});
    const read = run === null ? null : await readNdfSettings(run, null);
    if (read === null) return;
    const definitionOf = (key: string): NdfSettingDefinition | undefined => read.definitions?.items.find((d) => d.key === key);
    if (user !== null) await applyUser(user, definitionOf);
    for (const change of toPc) await settle(change, () => applyToPc(change, definitionOf(change.key)));
  };

  return {
    accept: (given) => {
      waiting = given;
      working ??= (async () => {
        while (waiting !== null) {
          const next: Given = waiting;
          waiting = null;
          await apply(next).catch(deps.onProblem);
        }
      })().finally(() => {
        working = null;
      });
      return working;
    },
    results: () => (changed.size === 0 && received === null ? null : { results: [...changed.values()], ...(received === null ? {} : { user: received }) }),
    sent: ({ results, user }) => {
      for (const result of results) if (changed.get(result.change_id) === result) changed.delete(result.change_id);
      if (received === user) received = null;
    },
    writesOf: (place) => writes.get(place) ?? 0,
  };
}

// ---- コンテナの NDF へ渡す ----

type Delivered = { readonly text: string; readonly refused: string | null };
export type NdfSettingsDelivery = {
  /** PC の設定のうち、この場所へまだ渡していないものを渡す。NDF が断った中身は、変わるまで渡し直さない */
  sync(place: string, receive: SettingsReceiver, files: PcSettings): Promise<void>;
  /** 止めたコンテナを忘れ、次に動いたときに渡し直す */
  retain(places: readonly string[]): void;
  /** 渡したものが変わると変わる値 */
  stampOf(place: string): string;
  undeliveredOf(place: string): NonNullable<NdfSettingReading["undelivered"]>;
};

export function createNdfSettingsDelivery(): NdfSettingsDelivery {
  const delivered = new Map<string, Map<NdfPcFileScope, Delivered>>();
  return {
    sync: async (place, receive, files) => {
      const known = delivered.get(place) ?? new Map<NdfPcFileScope, Delivered>();
      delivered.set(place, known);
      for (const scope of ndfPcFileScope.options) {
        // PC に 1 度も無いスコープには触れない。渡した後に消えたら、空にする
        const text = files[scope] ?? (known.has(scope) ? EMPTY : undefined);
        if (text === undefined || known.get(scope)?.text === text) continue;
        const outcome = await receive(scope, text).then(writeOutcomeOf, () => null);
        if (outcome !== null) known.set(scope, { text, refused: outcome.refused });
      }
    },
    retain: (places) => {
      for (const place of delivered.keys()) if (!places.includes(place)) delivered.delete(place);
    },
    stampOf: (place) => createHash("sha256").update(JSON.stringify([...(delivered.get(place) ?? [])])).digest("hex"),
    undeliveredOf: (place) => [...(delivered.get(place) ?? [])].flatMap(([scope, { refused }]) => (refused === null ? [] : [{ scope, text: refused }])),
  };
}
