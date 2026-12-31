import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { EvaluatedFlag } from "@nd-factory/contracts/feature-flags";
import { type MachineNdfChange, type NdfChangeResult, type NdfSettingResultsRequest, type NdfSettingsResponse } from "@nd-factory/contracts/machine-endpoint";
import { NDF_SETTING_VALUE_MAX, type NdfPcFileScope, ndfPcFileScope, type NdfSettingDefinition, type NdfSettingReading } from "@nd-factory/contracts/rows/local";
import { ndfSettingRefusal, sameNdfValue } from "@nd-factory/core/ndf-setting";
import { redact } from "@nd-factory/core/redact";
import { type PcSettings, readNdfSettings, type SettingsReceiver, type SettingsRunner, writeOutcomeOf } from "./ndf-settings.ts";
import { readTextOrNull, writeFileAtomic } from "./state.ts";

// フロントで変えた ndf設定を PC のファイルへ書き、PC の設定をコンテナの NDF へ渡す（docs/nd-factory/detail/ndf-settings.md の「正本と受け渡し」）。
// API が乗っ取られても書ける範囲が広がらないよう、自分で読んだ定義で照らす。PC のファイルは、書く前に、一時のコンテナの NDF に全体を受け取らせて確かめる

/** 値の無い設定のファイル */
export const EMPTY = '{"version":1}\n';
/** 書く直前にファイルが変わっていたとき、読み直してやり直す回数 */
const WRITE_TRIES = 3;

type Data = Readonly<Record<string, unknown>>;
const isData = (value: unknown): value is Data => typeof value === "object" && value !== null && !Array.isArray(value);
export const textOf = (data: Data): string => `${JSON.stringify(data, null, 2)}\n`;

/** 設定のファイルの中身。JSON のオブジェクトでなければ null */
export function parse(text: string): Data | null {
  try {
    const data: unknown = JSON.parse(text);
    return isData(data) ? data : null;
  } catch {
    return null;
  }
}

export function valueAt(data: unknown, at: readonly string[]): unknown {
  const [head, ...rest] = at;
  if (head === undefined) return data;
  return isData(data) && Object.hasOwn(data, head) ? valueAt(data[head], rest) : undefined;
}

/** `at` に `value` を置いた写し。undefined なら消し、空になった途中のオブジェクトも消す */
export function withValue(data: Data, at: readonly string[], value: unknown): Data {
  const [head = "", ...rest] = at;
  const { [head]: below, ...others } = data;
  const next = rest.length === 0 ? value : withValue(isData(below) ? below : {}, rest, value);
  if (next === undefined || (value === undefined && isData(next) && Object.keys(next).length === 0)) return others;
  // 元のキーの並びを保つ
  return { ...data, [head]: next };
}

// ---- フロントで変えた値を書く ----

type Judged = Pick<NdfChangeResult, "state"> & Partial<Pick<NdfChangeResult, "current" | "text">>;

/** 今の値（無ければ undefined）を見て、書かずに終わる結果。書いてよければ null */
function judge(now: unknown, { value, expected }: Pick<MachineNdfChange, "value" | "expected">): Judged | null {
  // 前に書いた後、結果を送る前に起き直した
  if (sameNdfValue(now === undefined ? null : JSON.stringify(now), value)) return { state: "applied" };
  // フロントへは伏せた値を送っているので、同じ伏せ方をした値と比べる
  const shown = now === undefined ? null : JSON.stringify(redact(now));
  return sameNdfValue(shown, expected) ? null : { state: "conflict", current: shown === null || shown.length > NDF_SETTING_VALUE_MAX ? null : shown };
}

/** 控えの中身。無いか壊れていれば空（消さずに残す側に倒す） */
function flagNamesOf(text: string | null): readonly string[] {
  try {
    const names: unknown = JSON.parse(text ?? "[]");
    return Array.isArray(names) ? names.filter((name) => typeof name === "string") : [];
  } catch {
    return [];
  }
}

export type NdfSettingsWriter = {
  /** 受け取ったユーザーの設定と変更を、裏で 1 つずつ書く。今だけ書けなかったものは結果を出さず、サーバーが次の知らせで渡し直す。返る約束は、渡されたものをすべて試し終わると解ける */
  accept(given: Pick<NdfSettingsResponse, "user" | "changes">): Promise<void>;
  /** ハートビートで受けた、ユーザーのスコープに書く NDF のフラグの全部を、同じ裏の列で書く。今だけ書けなければ、次のハートビートで試し直す */
  acceptFlags(flags: readonly EvaluatedFlag[]): Promise<void>;
  /** まだ送っていない結果。無ければ null */
  results(): NdfSettingResultsRequest | null;
  sent(request: NdfSettingResultsRequest): void;
};

type Given = Pick<NdfSettingsResponse, "user" | "changes">;
type DefinitionOf = (key: string) => NdfSettingDefinition | undefined;
type WriterDeps = {
  readonly pathOf: (scope: NdfPcFileScope) => string;
  /** 一時のコンテナの NDF。イメージがまだ無ければ null */
  readonly runnerOf: (files: PcSettings) => Promise<SettingsRunner | null>;
  /** `user.json` に書いた NDF のフラグの名前の控えのファイル。前に書いて今は受けないフラグを消し、手で書いたフラグは残すために要る。
   * 裏で書くので、送信が token を書き換える `state.json` には置かない（読み直しの間に古い token へ戻しうる） */
  readonly flagNamesPath: string;
  readonly onResult: () => void;
  readonly onProblem: () => void;
};

/** 変えた後の全体を、NDF が受け取れるか。今だけ確かめられなければ null */
async function check(deps: WriterDeps, files: PcSettings): Promise<ReturnType<typeof writeOutcomeOf>> {
  const run = await deps.runnerOf(files);
  return run === null ? null : writeOutcomeOf(await run("list"));
}

async function save(deps: WriterDeps, scope: NdfPcFileScope, text: string): Promise<void> {
  const path = deps.pathOf(scope);
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomic(path, text, 0o600);
}

/** ユーザーの設定の全体を書く。problem は、断られた理由か、書けたら null。今だけ確かめられなければ、結果の代わりに null */
async function applyUser(deps: WriterDeps, user: NonNullable<Given["user"]>, definitionOf: DefinitionOf): Promise<{ readonly problem: string | null } | null> {
  // この NDF が知らないキーは、NDF が使わないだけなので残す
  const refused = user.values.find(({ key, value }) => definitionOf(key) !== undefined && ndfSettingRefusal(definitionOf(key), "user", value) !== null);
  if (refused !== undefined) return { problem: refused.key };
  const text = textOf(user.values.reduce<Data>((data, { key, value }) => withValue(data, key.split("."), JSON.parse(value)), { version: 1 }));
  if ((await readTextOrNull(deps.pathOf("user"))) !== text) {
    const outcome = await check(deps, { user: text });
    if (outcome === null) return null;
    if (outcome.refused !== null) return { problem: outcome.refused };
    await save(deps, "user", text);
  }
  return { problem: null };
}

/** `user.json` に NDF のフラグを書く関数を作る */
function createFlagsApplier(deps: WriterDeps): (flags: readonly EvaluatedFlag[]) => Promise<void> {
  /** NDF が断った中身。変わるまで確かめ直さない */
  let refusedFlags: string | null = null;
  /** 受けたフラグだけを書き換え、`user.json` のほかの値は残す。フラグを決めておらず、ファイルも無ければ作らない */
  return async (flags) => {
    const path = deps.pathOf("user");
    const before = await readTextOrNull(path);
    const data = parse(before ?? EMPTY);
    if (data === null) return;
    const known = flagNamesOf(await readTextOrNull(deps.flagNamesPath));
    const names = flags.map(({ name }) => name);
    const cleared = known.filter((name) => !names.includes(name)).reduce<Data>((rest, name) => withValue(rest, name.split("."), undefined), data);
    const next = flags.reduce<Data>((rest, { name, on }) => withValue(rest, name.split("."), on), cleared);
    const text = textOf(next);
    if (JSON.stringify(next) !== JSON.stringify(data)) {
      if (text === refusedFlags) return;
      const outcome = await check(deps, { user: text });
      if (outcome === null) return;
      if (outcome.refused !== null) {
        refusedFlags = text;
        return deps.onProblem();
      }
      // 確かめている間に PC で変わっていたら、次のハートビートでやり直す
      if ((await readTextOrNull(path)) !== before) return;
      await save(deps, "user", text);
      deps.onResult();
    }
    if (JSON.stringify(known) !== JSON.stringify(names)) await writeFileAtomic(deps.flagNamesPath, JSON.stringify(names), 0o600);
  };
}

/** PC の設定の変更 1 つを書く。今だけ書けなければ null */
async function applyToPc(deps: WriterDeps, change: MachineNdfChange, definition: NdfSettingDefinition | undefined): Promise<Judged | null> {
  const { key, value } = change;
  if (ndfSettingRefusal(definition, "pc", value) !== null) return { state: "failed" };
  const at = key.split(".");
  for (let tries = 0; tries < WRITE_TRIES; tries += 1) {
    const before = await readTextOrNull(deps.pathOf("pc"));
    const data = parse(before ?? EMPTY);
    if (data === null) return { state: "failed", text: "pc.json" };
    const judged = judge(valueAt(data, at), change);
    if (judged !== null) return judged;
    const text = textOf(withValue(data, at, value === null ? undefined : JSON.parse(value)));
    const outcome = await check(deps, { pc: text });
    if (outcome === null) return null;
    if (outcome.refused !== null) return { state: "failed", text: outcome.refused };
    // 確かめている間に PC で変わっていたら、読み直して判定からやり直す
    if ((await readTextOrNull(deps.pathOf("pc"))) !== before) continue;
    await save(deps, "pc", text);
    return { state: "applied" };
  }
  return null;
}

export function createNdfSettingsWriter(deps: WriterDeps): NdfSettingsWriter {
  type Waiting = Given & { readonly flags?: readonly EvaluatedFlag[] };
  let waiting: Waiting | null = null;
  let working: Promise<void> | null = null;
  const changed = new Map<string, NdfChangeResult>();
  let received: NonNullable<NdfSettingResultsRequest["user"]> | null = null;
  const applyFlags = createFlagsApplier(deps);

  const apply = async ({ user, changes }: Given): Promise<void> => {
    if (user === null && changes.length === 0) return;
    const run = await deps.runnerOf({});
    const read = run === null ? null : await readNdfSettings(run, null);
    if (read === null) return;
    const definitionOf: DefinitionOf = (key) => read.definitions?.items.find((d) => d.key === key);
    const written = user === null ? null : await applyUser(deps, user, definitionOf);
    if (user !== null && written !== null) {
      received = { version: user.version, problem: written.problem };
      deps.onResult();
    }
    for (const change of changes) {
      // 今だけ書けなければ、結果を出さない
      const result = await applyToPc(deps, change, definitionOf(change.key));
      if (result === null) continue;
      changed.set(change.change_id, { change_id: change.change_id, current: null, text: "", ...result });
      deps.onResult();
    }
  };

  const start = (given: Waiting): Promise<void> => {
    waiting = given;
    working ??= (async () => {
      while (waiting !== null) {
        const next: Waiting = waiting;
        waiting = null;
        await apply(next).catch(deps.onProblem);
        if (next.flags !== undefined) await applyFlags(next.flags).catch(deps.onProblem);
      }
    })().finally(() => {
      working = null;
    });
    return working;
  };

  return {
    // 後から届いたユーザーの設定の全体は、待っているフラグより新しい値を含む
    accept: (given) => start(given.user === null && waiting?.flags !== undefined ? { ...given, flags: waiting.flags } : given),
    acceptFlags: (flags) => start({ user: null, changes: [], ...waiting, flags }),
    results: () => (changed.size === 0 && received === null ? null : { results: [...changed.values()], ...(received === null ? {} : { user: received }) }),
    sent: ({ results, user }) => {
      for (const result of results) if (changed.get(result.change_id) === result) changed.delete(result.change_id);
      if (received === user) received = null;
    },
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
