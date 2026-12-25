import { FEATURE_FLAGS_MAX, isNdfFlagName, NDF_FLAG_PREFIX, type EvaluatedFlag } from "@nd-factory/contracts/feature-flags";
import { NDF_PC_PLACE, type NdfSettingDefinition, type NdfSettingValue, type NdfWrittenSetting } from "@nd-factory/contracts/rows/local";
import { FLAGS_PK, globalFlagCodec, userFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Db } from "@nd-factory/core/db";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import { decidedValue } from "@nd-factory/core/feature-flags";
import { isNdfSettingWritable } from "@nd-factory/core/ndf-setting";
import { readDefinitions, readSettingValues } from "../local/ndf-settings.ts";
import { readsOwnMachines } from "../local/visibility.ts";
import { readOwnerMachines } from "../machines/rows.ts";
import { loadAll } from "../projects/rows.ts";

// SaaS 管理ページで決める NDF のフラグ（#1701。docs/nd-factory/detail/saas-admin.md の「NDF のフラグ」）。値は nd-factory のフラグと同じ区切り FLAGS に置き、
// 評価はせずに、利用者ごとの 1 つの値にして NDF のユーザーのスコープへ渡す。どのフラグがあるかは、マシンから届いた NDF の定義から読む

// その利用者のユーザーのスコープに書く NDF のフラグの全部。どの段でも決めておらず、本人も書いていないフラグは入れない（既定の値を書き写さない）。
// own は、本人が ndf設定のページで書いたユーザーの値。両方にあれば、NDF の重ね方と同じく、1 つでも Off なら Off にする
export async function userNdfFlags(db: Db, userId: string, own: readonly NdfWrittenSetting[]): Promise<EvaluatedFlag[]> {
  const [globals, users] = await Promise.all([
    loadAll(db, globalFlagCodec, FLAGS_PK, `GLOBAL#${NDF_FLAG_PREFIX}`, "saas"),
    loadAll(db, userFlagCodec, FLAGS_PK, `USER#${userId}#${NDF_FLAG_PREFIX}`, "saas"),
  ]);
  const valuesOf = (rows: typeof globals | typeof users) => new Map(rows.map(({ row }) => [row.name, row.on]));
  const settings = { global: valuesOf(globals), user: valuesOf(users) };
  const written = new Map(own.filter(({ key }) => isNdfFlagName(key)).map(({ key, value }) => [key, JSON.parse(value) === true]));
  return [...new Set([...settings.global.keys(), ...settings.user.keys(), ...written.keys()])]
    .sort()
    .slice(0, FEATURE_FLAGS_MAX)
    .map((name) => ({ name, on: [decidedValue(name, settings), written.get(name)].every((on) => on !== false) }));
}

// PC へ渡すユーザーの設定の値。本人が書いた値の NDF のフラグを、管理で決めた値と合わせたものに置き換える
export const withNdfFlags = (own: readonly NdfWrittenSetting[], flags: readonly EvaluatedFlag[]): NdfWrittenSetting[] =>
  [...own.filter(({ key }) => !isNdfFlagName(key)), ...flags.map(({ name, on }) => ({ key: name, value: String(on) }))].sort((a, b) => (a.key < b.key ? -1 : 1));

type OwnMachine = { readonly machine_id: string; readonly name: string; readonly definitions: readonly NdfSettingDefinition[]; readonly values: readonly NdfSettingValue[] };

// ユーザーのスコープに真偽で書けるフラグの定義だけを使う
const isFlagDefinition = (definition: NdfSettingDefinition): boolean => isNdfFlagName(definition.key) && isNdfSettingWritable(definition, "user") && definition.rule.type === "boolean";

// 呼んだ人のマシンごとの、NDF のフラグの定義と、今効いている値（どちらも「PC だけ」の場所。nd ランタイムが組み立てたイメージの NDF の答え）
export async function readNdfFlagMachines({ principal, db, clock }: HandlerContext): Promise<OwnMachine[]> {
  if (!readsOwnMachines(principal)) return [];
  const nowMs = clock.epochMs();
  return Promise.all(
    (await readOwnerMachines(db, principal.userId)).map(async ({ machine_id, name }) => {
      const [definitions, values] = await Promise.all([readDefinitions(db, machine_id, NDF_PC_PLACE, nowMs), readSettingValues(db, machine_id, NDF_PC_PLACE, nowMs)]);
      return { machine_id, name, definitions: (definitions ?? []).filter(isFlagDefinition), values: values.filter(({ key }) => isNdfFlagName(key)) };
    }),
  );
}
