import { z } from "zod";
import { ITEM_REASONS, REASON_CODE, type ReasonDef } from "./reasons.ts";
import { MAX_ITEMS } from "./values.ts";

// 操作の定義の型と組み立て。操作の表（operations/*.ts）の行はどれも defineOperation で作る（docs/nd-factory/detail/contracts.md の「操作の形」）

// 要求の本文の要素の数の上限。値の正本は values.ts（itemsArray の既定）で、操作の規約の値としてここからも出す
export { MAX_ITEMS };

// 冪等の鍵の済みの行を残す秒（24 時間）
export const IDEMPOTENCY_TTL_SECONDS = 86400;

// 行を作る書き込みの、成功の結果と読み出しの側の書いた後の行の見本の件数（生成とダミーの両方が読む）
export const AFTER_ROWS = 5;

export type Endpoint = "user" | "machine";
export type Access = "read" | "write";
export type HumanOnly = "always" | "per_item" | "never";
export type DelegationKind = "read" | "run" | "manage";
// ミッションの証明に閉じる操作の印（docs/nd-factory/mission-freedom.md の「ミッションの証明」）。always は要求全体、per_item は要素ごとに断る。
// path は、断った答えに載せる、本人が押すページの path。{項目} は要素の ID で埋める
export type MissionClosed = { readonly when: "always" | "per_item"; readonly path: `/${string}` };
export type FeatureId = `F${number}`;
export type IssueNumber = `#${number}`;

// 形の未定。どの値も通さない形と、受け持つ子の番号を持つ
export type PendingShape = { kind: "pending"; owner: string; schema: z.ZodNever };

export type Shape = z.ZodType | PendingShape;

// 成功の要素の結果の封筒。ok を z.literal(true) で持つ strictObject（okItem・okList）で、resultSchemaOf の和を ok で分けられる。
// z.object と z.strictObject は型の上で見分けられないため、strict かは defineOperation（checkResult）が実行の時に照らす
export type SuccessEnvelope = z.ZodObject<{ ok: z.ZodLiteral<true> } & z.core.$ZodShape, z.core.$strict>;

export type ResultShape = SuccessEnvelope | PendingShape;

// 入力欄の項目だけの形。strictObject か、strictObject だけの判別つきの union（入力欄どうしの条件は refinement でなく枝で書く）
export type FieldsShape = z.ZodObject | z.ZodDiscriminatedUnion<readonly z.ZodObject[]>;

// 書いた後に変わる読み出しと、その読み出しの対象の ID を取り出す項目（item.<項目> か result.item.<項目>）。
// discriminator は入力欄の判別の鍵で、判別値ごとに読み出しの側の書いた後の見本を選ぶ。
// appendedRef は、一覧の行を変える書き込みが足す行（取り下げの項目など）の、変えた行の ID を持つ項目の名前
export type AfterTarget = { readonly read: string; readonly target: string; readonly discriminator?: string; readonly appendedRef?: string };

// 既にある行を変える書き込みの、読み出しの側の見本。変えた後の行と、足す行（取り下げの項目など）
export type AfterChange = { row: unknown; appended?: unknown };

// 書いた場面だけ生成した見本を上書きする。empty は要素 1 個に返す空の結果 1 件（null は空の場面を持たない）。
// byRole は席の役割ごとの normal、byProject はプロジェクトの ID ごとの一覧の見本、after は書いた後の読み出しの見本である。
// after の鍵は <書き込みの操作の名前> か <書き込みの操作の名前>.<判別値の形>（afterSampleKey で作る。manual.review は manual%2Ereview、数の 1 は ~n1）。行を作る書き込みは k 件目の行（一覧）か結果（1 件）の並び、
// 既にある行を変える書き込みは行の ID を鍵にした AfterChange の表。
// refusals は書き込みの対象（反映先の項目をアイテムから取る item.<項目> の値）の ID ごとに、その対象へのアイテムが返す失敗の理由のコードで、
// 今の状態が送った照合の値と食い違う見本の対象を作る
export type OperationExamples = {
  normal?: unknown[];
  edge?: unknown[];
  empty?: unknown;
  byRole?: { owner: unknown[]; member: unknown[] };
  after?: Record<string, unknown[] | Record<string, AfterChange>>;
  byProject?: Record<string, unknown[]>;
  refusals?: Record<string, string>;
};

// 同じ対象の決まり。同じ対象を見分ける、アイテムの最上位の項目の名前の並びか、冪等キーを除いたアイテムの全体で比べる "item"
export type SameTarget = readonly [string, ...string[]] | "item";

// defineOperation へ渡す値。既定を持つ項目は省ける
export type OperationInput<N extends string, I extends Shape, R extends ResultShape> = {
  name: N;
  endpoint?: Endpoint;
  features?: readonly FeatureId[];
  access: Access;
  humanOnly?: HumanOnly;
  missionClosed?: MissionClosed | null;
  closedInTab?: boolean;
  mcpRead?: string | null;
  delegationKind?: DelegationKind | null;
  ownerOnly?: boolean;
  allOrNothing?: { maxItems: number } | null;
  idempotencyKey?: boolean;
  // 読む操作と形の未定の操作は省くと "item"。形の決まった書く操作は省けない（resolveSameTarget）
  sameTarget?: SameTarget;
  resultOnlyField?: string | null;
  secretFields?: readonly string[];
  onceOnly?: readonly string[];
  item: I;
  result: R;
  fields?: FieldsShape | null;
  after?: readonly AfterTarget[];
  targetId?: string | null;
  rowId?: string | null;
  secretInput?: boolean;
  syncOutbound?: boolean;
  periodic?: boolean;
  reasons?: readonly ReasonDef[];
  auditKeys?: readonly string[];
  order?: string | null;
  examples?: OperationExamples | null;
  description_en?: string;
  owner: IssueNumber;
};

// 操作の定義。項目の並びは生成物の JSON の鍵の順でもある
export type OperationDef<N extends string = string, I extends Shape = Shape, R extends ResultShape = ResultShape> = {
  readonly name: N;
  readonly entity: string;
  readonly verb: string;
  readonly endpoint: Endpoint;
  readonly route: string;
  readonly features: readonly FeatureId[];
  readonly access: Access;
  readonly humanOnly: HumanOnly;
  // ミッションの証明に閉じる操作の印。無ければ null で、ミッションのセッションの AI も本人と同じに呼べる
  readonly missionClosed: MissionClosed | null;
  // 手元の Chrome のつないだタブの要求には、開発者モードの接続でも閉じる操作の印（docs/nd-factory/local-browser.md の「開発者モード」）
  readonly closedInTab: boolean;
  readonly mcpRead: string | null;
  readonly delegationKind: DelegationKind | null;
  readonly ownerOnly: boolean;
  readonly allOrNothing: { readonly maxItems: number } | null;
  readonly idempotencyKey: boolean;
  // 同じ対象の決まり。1 つの要求の中の 2 つのアイテムが同じ対象を指すかを、この値で見分ける
  readonly sameTarget: SameTarget;
  // 結果の照会（保存済みの結果を知るためだけの送り直し）を表すアイテムの項目の名前。持たない操作は null。
  // この項目はアイテムのフィンガープリントに入れないため、1 回目の要求と照会は同じ冪等キーの行に当たる
  readonly resultOnlyField: string | null;
  // 冪等の鍵の指紋に入れないアイテムの項目。短い秘密の値は、残した SHA-256 から総当たりで当てられる。
  // 同じ鍵で値だけを替えた送り直しは見分けられず 1 回目の結果を返すため、呼び手は値を打ち直すたびに鍵を替える
  readonly secretFields: readonly string[];
  // 1 回だけ返す値（委任の token など）の、成功の結果の中の場所（"item.token" の形）。冪等の鍵の 2 回目はこの場所だけを null にする
  readonly onceOnly: readonly string[];
  readonly item: I;
  readonly result: R;
  // 入力欄の項目だけの形。入力欄を持たない操作は null
  readonly fields: FieldsShape | null;
  // 書いた後に変わる読み出し。読む操作と反映先の無い書き込みは空
  readonly after: readonly AfterTarget[];
  // 1 件の読み出しの、対象自身の ID の項目の名前（アイテムと結果の item の両方にある項目）。null なら、両方にある名前が _id で終わる項目が 1 つだけのときにそれを使う。
  // 所属先の ID（project_id など）が入出力に共存する読み出しは、これを書いて対象自身の ID を示す
  readonly targetId: string | null;
  // 一覧の行自身の ID の項目の名前（一覧の操作だけ）。null なら、行の形に名前が _id で終わる項目が 1 つだけのときにそれを使う。
  // 行が所属先の ID（thread_id など）も持つ一覧は、これを書いて行自身の ID を示す。生成の照らし・ダミーの書き込みと読み直しが同じ項目を使う
  readonly rowId: string | null;
  // アイテムに秘密の値か認可の情報（送信先の値・認可コード・ログインの資格情報など）を含む操作か。
  // ダミーの再送の記録（dummyReplayOf）は、この印によらず、どの操作の記録も呼び手が端末の暗号化（apps/web の offline/crypto.ts の seal）を通してだけ残す
  readonly secretInput: boolean;
  // 要求の処理の中で、このサービスの表の外にあるサービス（Cognito など）を呼び、取り消せない変化を起こす操作か（logins.delete・notification_targets.test）。
  // 真の操作だけがハンドラーから要求元の照らし（HandlerContext.checkRequester）を呼べる。真の操作の確定しなかった借りは、
  // 借りの期限の後でも中身の違う送り直しで取り直さない（docs/nd-factory/detail/core.md の「冪等キー」）。読む操作は持たない
  readonly syncOutbound: boolean;
  // 定期の通信（人の操作でなく、間隔か相手の合図でひとりでに送られる要求）の操作か。書かなければ偽で、操作の記録を書く側に倒れる
  // （docs/nd-factory/detail/contracts.md の「定期の通信の印」）
  readonly periodic: boolean;
  readonly reasons: readonly ReasonDef[];
  readonly auditKeys: readonly string[];
  readonly order: string | null;
  readonly examples: OperationExamples | null;
  readonly description_en: string;
  readonly owner: IssueNumber;
};

export class OperationDefinitionError extends Error {
  override name = "OperationDefinitionError";
}

const SEGMENT = "[a-z][a-z0-9_]*";
const USER_NAME = new RegExp(`^${SEGMENT}\\.${SEGMENT}$`);

function splitName(name: string, endpoint: Endpoint): { entity: string; verb: string; route: string } {
  const pattern = endpoint === "user" ? USER_NAME : new RegExp(`^${endpoint}\\.${SEGMENT}\\.${SEGMENT}$`);
  if (!pattern.test(name)) throw new OperationDefinitionError(`操作の名前の形が受け口 ${endpoint} に合わない: ${name}`);
  const parts = name.split(".");
  const entity = parts.at(-2) ?? "";
  const verb = parts.at(-1) ?? "";
  return { entity, verb, route: `/v1/${parts.join("/")}` };
}

function fail(name: string, why: string): never {
  throw new OperationDefinitionError(`${name}: ${why}`);
}

function checkReasons({ name, reasons }: Pick<OperationDef, "name" | "reasons">): void {
  const common = new Set<string>(ITEM_REASONS.map((r) => r.code));
  const seen = new Set<string>();
  for (const r of reasons) {
    if (!REASON_CODE.test(r.code)) fail(name, `理由のコードの形が違う: ${r.code}`);
    if (r.when !== "always") fail(name, `操作ごとの理由の when は always だけ: ${r.code}`);
    if (common.has(r.code)) fail(name, `共通の理由のコードを書いている: ${r.code}`);
    if (seen.has(r.code)) fail(name, `理由のコードが重なる: ${r.code}`);
    seen.add(r.code);
  }
}

// 成功の要素の item はオブジェクト（docs/nd-factory/detail/contracts.md の「本文は配列」）。
// 1 つのオブジェクトか、どの選択肢もオブジェクトの和（z.union・z.discriminatedUnion）を通す
export type ItemObjectShape = z.ZodObject | z.ZodUnion<readonly z.ZodObject[]>;

function isObjectShape(schema: unknown): boolean {
  if (schema instanceof z.ZodObject) return true;
  if (schema instanceof z.ZodUnion) return schema.options.length > 0 && schema.options.every(isObjectShape);
  return false;
}

// 失敗の要素だけが持つキー。成功の封筒には置かない
const FAILURE_KEYS = ["status", "reason", "fields"] as const;

// 成功の結果が ok: true の strict な封筒かを照らす。型の制約を as で外した定義も、ここで落とす。
// 封筒のキーは docs/nd-factory/detail/contracts.md の「本文は配列」に合わせる。list の操作は ok・items・next_cursor、ほかは ok・item。
// 受け口 user は封筒をこのキーだけにする。受け口 user でない経路は応答に足す値を文書が持つため、
// 決まったキーを必ず持ち、失敗の要素のキーを持たないことだけを照らす
// 封筒が ok: true を持つ strictObject か
function checkOk(name: string, result: z.ZodObject): void {
  const ok: unknown = result.shape["ok"];
  if (!(ok instanceof z.ZodLiteral) || ok.values.size !== 1 || !ok.values.has(true)) fail(name, "成功の結果の封筒は ok を z.literal(true) で持つ");
  if (!(result.def.catchall instanceof z.ZodNever)) fail(name, "成功の結果の封筒は strictObject で組む");
}

// 一覧の封筒の items が配列で、next_cursor が文字列か null か
function checkListBody(name: string, shape: Record<string, unknown>): void {
  if (!(shape["items"] instanceof z.ZodArray)) fail(name, "一覧の成功の結果の items は配列で持つ");
  const cursor = shape["next_cursor"];
  if (!(cursor instanceof z.ZodNullable) || !(cursor.unwrap() instanceof z.ZodString)) fail(name, "一覧の成功の結果の next_cursor は文字列か null で持つ");
}

function checkResult({ name, verb, endpoint, result }: Pick<OperationDef, "name" | "verb" | "endpoint" | "result">): void {
  if (isPending(result)) return;
  if (!(result instanceof z.ZodObject)) fail(name, "成功の結果は okItem・okList の封筒で書く");
  const shape: Record<string, unknown> = result.shape;
  checkOk(name, result);
  const required = verb === "list" ? ["ok", "items", "next_cursor"] : ["ok", "item"];
  for (const key of required) {
    const field = shape[key];
    if (!(field instanceof z.ZodType) || field.safeParse(undefined).success) fail(name, `成功の結果の封筒は ${key} を必ず持つ`);
  }
  if (verb === "list") checkListBody(name, shape);
  else if (!isObjectShape(shape["item"])) fail(name, "成功の結果の item はオブジェクトの形（z.object か、オブジェクトだけの和）で持つ");
  const keys = Object.keys(shape);
  for (const key of FAILURE_KEYS) if (keys.includes(key)) fail(name, `成功の結果の封筒に失敗の要素のキーを置かない: ${key}`);
  if (endpoint === "user") {
    const extra = keys.filter((k) => !required.includes(k));
    if (extra.length > 0) fail(name, `成功の結果の封筒は ${required.join("・")} だけを持つ: ${extra.join("・")}`);
  }
}

const ONCE_ONLY_PATH = new RegExp(`^${SEGMENT}(?:\\.${SEGMENT})*$`);

// 場所の値を受ける形（オブジェクトの和は、その鍵を持つ選択肢のすべて）。
// 末尾の場所は settleIdempotency が値ごと null に替えるので、配列や包み（optional・nullable・default・nonoptional など）を含めたその場所の形そのものを返す。
// 場所の途中では包みを外し、配列は要素の形へ下りる（settleIdempotency も要素ごとに同じ場所を替え、null の途中の値はそのまま残す）
function schemasAt(schema: z.ZodType, segments: readonly string[]): z.ZodType[] {
  const [head, ...rest] = segments;
  if (head === undefined) return [schema];
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault ||
    schema instanceof z.ZodReadonly ||
    schema instanceof z.ZodCatch ||
    schema instanceof z.ZodNonOptional
  ) {
    return schemasAt(schema.def.innerType as z.ZodType, segments);
  }
  if (schema instanceof z.ZodArray) return schemasAt(schema.element as z.ZodType, segments);
  if (schema instanceof z.ZodUnion) return (schema.options as z.ZodType[]).flatMap((o) => schemasAt(o, segments));
  if (!(schema instanceof z.ZodObject)) return [];
  const field: unknown = (schema.shape as Record<string, unknown>)[head];
  return field instanceof z.ZodType ? schemasAt(field, rest) : [];
}

// 必ずある文字列だけを受ける形か（z.string とその書式・テンプレートの文字列・文字列だけのリテラルと列挙と、それだけの和）。
// optional・nullable などの包みは、値が無いか null でありうるため通さない
function isRequiredString(schema: z.ZodType): boolean {
  const type = schema._zod.def.type;
  if (type === "string" || type === "template_literal") return true;
  if (schema instanceof z.ZodLiteral) return [...schema.values].every((v) => typeof v === "string");
  if (schema instanceof z.ZodEnum) return schema.options.every((v) => typeof v === "string");
  if (schema instanceof z.ZodUnion) return schema.options.length > 0 && (schema.options as z.ZodType[]).every(isRequiredString);
  return false;
}

// 場所の値が、オブジェクトの和のどの選択肢でも、必ずある文字列か。ID として読む項目（反映先の項目・一覧の行自身の ID）を照らす。
// ダミーは文字列の値だけを ID として読むため、数や省ける項目を ID に指定すると、実行の時に ID を取れない
export function isStringIdAt(schema: z.ZodType, segments: readonly string[]): boolean {
  const [head, ...rest] = segments;
  if (head === undefined) return isRequiredString(schema);
  if (schema instanceof z.ZodUnion) return schema.options.length > 0 && (schema.options as z.ZodType[]).every((o) => isStringIdAt(o, segments));
  if (!(schema instanceof z.ZodObject)) return false;
  const field: unknown = (schema.shape as Record<string, unknown>)[head];
  return field instanceof z.ZodType && isStringIdAt(field, rest);
}

// 1 回だけ返す値の場所は冪等の鍵を持つ操作だけが持ち、2 回目に null へ替えても結果の形に合うよう、場所の形が null を受ける
function checkOnceOnly({ name, idempotencyKey, result, onceOnly: paths }: Pick<OperationDef, "name" | "idempotencyKey" | "result" | "onceOnly">): void {
  if (paths.length === 0) return;
  if (!idempotencyKey) fail(name, "1 回だけ返す値の場所は冪等の鍵を持つ操作だけが持つ");
  if (new Set(paths).size !== paths.length) fail(name, "1 回だけ返す値の場所が重なる");
  for (const path of paths) {
    if (!ONCE_ONLY_PATH.test(path)) fail(name, `1 回だけ返す値の場所の形が違う: ${path}`);
    if (path === "ok") fail(name, "1 回だけ返す値の場所に ok を置かない");
    if (isPending(result)) continue;
    const at = schemasAt(result, path.split("."));
    if (at.length === 0) fail(name, `1 回だけ返す値の場所が成功の結果に無い: ${path}`);
    if (!at.every((s) => s.safeParse(null).success)) fail(name, `1 回だけ返す値の場所の形は null を受ける: ${path}`);
  }
}

// strictObject か（z.object は余分なキーを通すが、itemWith が組むアイテムは strictObject で拒むため、入力欄の検査と API の合否が食い違う）
function isStrictObject(schema: unknown): schema is z.ZodObject {
  return schema instanceof z.ZodObject && schema.def.catchall instanceof z.ZodNever;
}

function isFieldsShape(schema: unknown): schema is FieldsShape {
  if (schema instanceof z.ZodDiscriminatedUnion) return schema.options.length > 0 && schema.options.every(isStrictObject);
  return isStrictObject(schema);
}

// 判別の鍵の値。JSON で表せる原始の値（文字列・有限の数・真偽値・null）だけで、数の 1 と文字列の "1" は別の値である。
// bigint と undefined は JSON Schema に出せないため、checkFields が入力欄の定義で拒む
export type DiscriminatorValue = string | number | boolean | null;

// JSON で表せる判別値か（bigint・undefined・NaN・Infinity は表せない）
function isJsonDiscriminator(value: unknown): value is DiscriminatorValue {
  return value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
}

// 判別つきの union の 1 つの枝の、判別の鍵が取りうる値（型を変えずに返す）。z.literal と z.enum のほかは列挙できないため null
function branchRawDiscriminatorValues(branch: z.ZodObject, key: string): unknown[] | null {
  const field: unknown = (branch.shape as Record<string, unknown>)[key];
  if (field instanceof z.ZodLiteral) return [...(field.values as Set<unknown>)];
  if (field instanceof z.ZodEnum) return [...(field.options as unknown[])];
  return null;
}

// 枝の判別の鍵が取りうる値のうち、JSON で表せるもの（表せない値は checkFields が定義で拒む）
function branchDiscriminatorValues(branch: z.ZodObject, key: string): DiscriminatorValue[] | null {
  return branchRawDiscriminatorValues(branch, key)?.filter(isJsonDiscriminator) ?? null;
}

// 入力欄の判別つきの union の、判別の鍵が取りうるすべての値（枝の順・型を変えない）。入力欄が判別つきの union でなければ空
export function discriminatorValuesOf(fields: FieldsShape | null): DiscriminatorValue[] {
  if (!(fields instanceof z.ZodDiscriminatedUnion)) return [];
  const key = String(fields.def.discriminator);
  return (fields.options as readonly z.ZodObject[]).flatMap((o) => branchDiscriminatorValues(o, key) ?? []);
}

// 枝の判別の鍵が、その値（型も含めて同じ値）を取りうるか。生成の照らしが判別値の枝を選ぶときに使う
export function branchHasDiscriminator(branch: z.ZodObject, key: string, value: DiscriminatorValue): boolean {
  return branchDiscriminatorValues(branch, key)?.includes(value) === true;
}

const TOKEN_CHAR = /^[A-Za-z0-9_-]$/;

// 英数字・_・- のほかの文字（「.」「%」「~」を含む）を、UTF-8 の各バイトの %XX に替える
function escapeToken(text: string): string {
  return [...new TextEncoder().encode(text)]
    .map((b) => {
      const c = String.fromCharCode(b);
      return b < 0x80 && TOKEN_CHAR.test(c) ? c : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");
}

// 判別値を見本の名前の末尾に置く形にする。値ごとに別の形になり（数の 1 は ~n1、文字列の "1" は 1）、「.」を含まない。
// 文字列は英数字・_・- のほかを %XX に替えた形（manual.review は manual%2Ereview、空の文字列は ~s）。
// 文字列でない値は「~」と型の印の後ろに値を同じ規則で替えた形（数は ~n、真偽値は ~b、null は ~z。0.5 は ~n0%2E5）。
// 文字列の「~」は %7E に替わるため、文字列の形が「~」で始まることはない
export function afterDiscriminatorToken(value: DiscriminatorValue): string {
  if (typeof value === "string") return value === "" ? "~s" : escapeToken(value);
  if (value === null) return "~z";
  const tag = typeof value === "number" ? "n" : "b";
  return `~${tag}${escapeToken(String(value))}`;
}

// 書いた後の見本の名前（<書き込みの操作の名前> か <書き込みの操作の名前>.<判別値の形>。判別値の形は afterDiscriminatorToken）。
// 生成の照らしとダミーの選び方と、見本を書く人が、この 1 つの関数で名前を作る
export function afterSampleKey(write: string, discriminator?: DiscriminatorValue): string {
  return discriminator === undefined ? write : `${write}.${afterDiscriminatorToken(discriminator)}`;
}

// 形の、名前が _id で終わる項目の名前（オブジェクトの和なら、どれかの選択肢にあるもの）
export function idFieldsOfShape(shape: unknown): string[] {
  const objects =
    shape instanceof z.ZodObject
      ? [shape]
      : shape instanceof z.ZodUnion || shape instanceof z.ZodDiscriminatedUnion
        ? (shape.options as unknown[]).filter((o): o is z.ZodObject => o instanceof z.ZodObject)
        : [];
  return [...new Set(objects.flatMap((o) => Object.keys(o.shape as Record<string, unknown>).filter((k) => k.endsWith("_id"))))];
}

// 一覧の操作の行の形。一覧でない操作と形の未定は null
export function listRowShapeOf(op: OperationDef): z.ZodType | null {
  if (op.verb !== "list" || isPending(op.result)) return null;
  const items: unknown = (op.result.shape as Record<string, unknown>)["items"];
  return items instanceof z.ZodArray ? (items.element as z.ZodType) : null;
}

// 一覧の行自身の ID の項目の名前。操作の定義の rowId があればそれを、無ければ行の形の、名前が _id で終わる項目が 1 つだけのときにそれを使う。
// 決まらなければ null（生成の照らしが rowId を書かせる）。生成の照らしとダミーの書き込みと読み直しが、どれもこの項目を使う
export function listRowIdFieldOf(op: OperationDef): string | null {
  if (op.verb !== "list") return null;
  if (op.rowId !== null) return op.rowId;
  const fields = idFieldsOfShape(listRowShapeOf(op));
  return fields.length === 1 ? (fields[0] ?? null) : null;
}

// 行の、行自身の ID の項目（listRowIdFieldOf）の文字列の値。取れなければ null
export function rowIdOf(value: unknown, field: string | null): string | null {
  return field === null ? null : stringAt(value, field);
}

// 一覧の行の所属のプロジェクトの ID の項目。プロジェクト別の見本（byProject）の鍵と照らす。
// 生成の照らし（artifacts.ts）とダミーの書き込みと読み直し（client.ts）が、どちらもこの項目と projectOf で所属を決める
export const PROJECT_FIELD = "project_id";

// 行の、所属のプロジェクトの ID（PROJECT_FIELD）の文字列の値。取れなければ null
export function projectOf(row: unknown): string | null {
  return stringAt(row, PROJECT_FIELD);
}

// 既にある行を変える書き込みの成功の結果が、変えた後の行（row）と食い違わないか。結果の item が行自身の ID の項目（rowField）か
// 所属のプロジェクトの ID（PROJECT_FIELD）を持つなら、どちらも row と同じ値のときだけ真で、持たない項目は照らさない。
// ダミーの選び方と生成の照らしの候補（after-pool.ts の successCandidatesOf）・成功の検査（client.ts の changedInProject）が、この 1 つの規則で照らす
export function resultMatchesRow(result: unknown, row: unknown, rowField: string | null): boolean {
  const resultRow = rowField === null ? null : resultItemFieldOf(result, rowField);
  const resultProject = resultItemFieldOf(result, PROJECT_FIELD);
  return (resultRow === null || resultRow === rowIdOf(row, rowField)) && (resultProject === null || resultProject === projectOf(row));
}

// 1 回だけ返す値を null に替えた写し（冪等の鍵の 2 回目に返す値）。場所は操作の定義の onceOnly（"item.token" の形）だけで、
// ほかの値は形を変えない。配列は要素ごとに同じ場所を替え、場所が無い結果（失敗の要素など）はそのまま。API とダミーの両方が使う
function nullAt(value: unknown, segments: readonly string[]): unknown {
  if (Array.isArray(value)) return value.map((v) => nullAt(v, segments));
  const [head, ...rest] = segments;
  if (head === undefined || value === null || typeof value !== "object" || !Object.hasOwn(value, head)) return value;
  const record = value as Record<string, unknown>;
  return { ...record, [head]: rest.length === 0 ? null : nullAt(record[head], rest) };
}

export function withoutOnceOnly<T>(result: T, onceOnly: readonly string[]): T {
  return onceOnly.reduce<unknown>((acc, path) => nullAt(acc, path.split(".")), result) as T;
}

// 形の中に refinement（refine・superRefine・z.custom）があるか。refinement の条件は JSON Schema と OpenAPI に出ない
function hasRefinement(schema: z.core.$ZodType, seen = new Set<z.core.$ZodType>()): boolean {
  if (seen.has(schema)) return false;
  seen.add(schema);
  const def = schema._zod.def as z.core.$ZodTypeDef & Record<string, unknown>;
  if (def.type === "custom") return true;
  if (((def.checks ?? []) as z.core.$ZodCheck[]).some((c) => c._zod.def.check === "custom")) return true;
  const children: unknown[] = [];
  if (def.type === "object") children.push(...Object.values(def.shape as Record<string, unknown>), def.catchall);
  else if (def.type === "lazy") children.push((def.getter as () => unknown)());
  else for (const key of ["element", "innerType", "options", "left", "right", "items", "rest", "keyType", "valueType", "in", "out"]) children.push(def[key]);
  return children.flat().some((c) => c instanceof z.core.$ZodType && hasRefinement(c, seen));
}

const READ_NAME = new RegExp(`^${SEGMENT}(?:\\.${SEGMENT})+$`);
// 書いた後の見本の名前（afterSampleKey）の判別値の部分（afterDiscriminatorToken の形）。区切りの「.」は %2E に替わって含まれない
const AFTER_DISCRIMINATOR = "~?(?:[A-Za-z0-9_-]|%[0-9A-F]{2})+";
// 書いた後の見本の名前は、書き込みの操作の名前か、その後ろに「.<判別値の形>」を付けたもの
const AFTER_KEY = new RegExp(`^${SEGMENT}(?:\\.${SEGMENT})+(?:\\.${AFTER_DISCRIMINATOR})?$`);
const AFTER_TARGET = new RegExp(`^(item|result\\.item)\\.(${SEGMENT})$`);

// 書いた後の反映先の項目（item.<項目> か result.item.<項目>）を解いたもの。side は対象の ID をアイテムと成功の結果のどちらから取るか、field は項目の名前。
// 反映先の項目の書き方を解くのはここだけで、定義の照らし・生成の照らし（checkAfter）・ダミーの選び方が同じ規則で読む
export type AfterPath = { readonly side: "item" | "result"; readonly field: string };

// 反映先の項目の文字列を解く。形が違えば null
export function afterPathOf(target: string): AfterPath | null {
  const m = AFTER_TARGET.exec(target);
  if (m === null) return null;
  return { side: m[1] === "item" ? "item" : "result", field: m[2] ?? "" };
}

// 配列でないオブジェクトならそれを、そうでなければ null を返す
function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringAt(value: unknown, field: string): string | null {
  const v = asRecord(value)?.[field];
  return typeof v === "string" ? v : null;
}

// 成功の結果（か 1 件の読み出しの結果）の item の、その項目の文字列の値
export function resultItemFieldOf(result: unknown, field: string): string | null {
  const item = asRecord(result)?.["item"];
  return stringAt(item, field);
}

// 反映先の対象の ID。アイテムの側はアイテムの項目、結果の側は成功の結果の item の項目の文字列の値。取れなければ null
export function afterTargetIdOf(path: AfterPath, item: unknown, result: unknown): string | null {
  return path.side === "item" ? stringAt(item, path.field) : resultItemFieldOf(result, path.field);
}

// 書いた後の反映先の種類。create は行を作る書き込みで、読み出しの側の見本を成功の結果の ID で引き、組ごとに使った結果の ID を記録する。
// modify は既にある対象を変える書き込みで、使った結果に数えない。読み出しの側の見本で決める。
// - 行の ID を鍵にした表: modify（変える行の見本で引く）
// - 並びで、一覧の読み出しか、対象の ID を成功の結果から取る 1 件の読み出し: create
// - 並びで、対象の ID をアイテムから取る 1 件の読み出し: modify（承認の答えや、入力で ID を指定した作成のように、その対象の状態を見本の先頭へ移す）
export type AfterKind = "create" | "modify";

export function afterKindOf(readIsList: boolean, path: AfterPath, sample: unknown[] | Record<string, AfterChange>): AfterKind {
  if (!Array.isArray(sample)) return "modify";
  return readIsList || path.side === "result" ? "create" : "modify";
}

// 行を作る反映先の、作った ID の取り方。made は書き込みの成功の結果から、seen は読み出しの側の見本から取る。
// 一覧は行自身の ID の項目（rowField。listRowIdFieldOf）の値で、結果の側は item の同じ項目の値。1 件の読み出しは反映先の項目の、item の値。
// 生成の照らしとダミーの選び方が同じ取り方を使う
export function createdIdsOf(
  readIsList: boolean,
  rowField: string | null,
  path: AfterPath,
): { made: (result: unknown) => string | null; seen: (sample: unknown) => string | null } {
  if (readIsList) {
    return { made: (result) => resultItemFieldOf(result, rowField ?? ""), seen: (sample) => rowIdOf(sample, rowField) };
  }
  const byField = (value: unknown) => resultItemFieldOf(value, path.field);
  return { made: byField, seen: byField };
}

function checkFields({ name, fields }: Pick<OperationDef, "name" | "fields">): void {
  if (fields === null) return;
  if (!isFieldsShape(fields)) fail(name, "入力欄の形は strictObject か、strictObject だけの判別つきの union で書く");
  if (hasRefinement(fields)) fail(name, "入力欄の形に refinement（refine・superRefine）を使わない。入力欄どうしの条件は判別つきの union の枝で書く");
  // 判別値ごとの書いた後の見本を生成で照らせるよう、判別の鍵は値を列挙できる形だけにする
  if (fields instanceof z.ZodDiscriminatedUnion) {
    const key = String(fields.def.discriminator);
    const branches = (fields.options as readonly z.ZodObject[]).map((o) => branchRawDiscriminatorValues(o, key));
    // 判別の鍵の名前に誤って貼った秘密の値を生成のログに出さないため、診断には鍵の名前も値も載せず、操作の名前と違反の種類だけを書く
    if (branches.some((values) => values === null)) {
      fail(name, "入力欄の判別の鍵は、どの枝も z.literal か z.enum で書く");
    }
    // bigint・undefined・NaN・Infinity は JSON Schema と見本の名前に出せないため拒む
    if (branches.some((values) => values?.some((v) => !isJsonDiscriminator(v)))) {
      fail(name, "入力欄の判別の鍵の値は、JSON で表せる文字列・有限の数・真偽値・null だけにする");
    }
  }
}

// 反映先の項目が、item.<項目> なら入力アイテムに、result.item.<項目> なら成功結果の item にあり、判別値の項目が入力欄の判別の鍵であるかを照らす。
// 反映先の欄に誤って貼った秘密の値や実際の端点を生成のログに出さないため、診断には欄の値を載せず、反映先の位置と違反の種類だけを書く
function checkAfter({ name, access, item, result, fields, after }: Pick<OperationDef, "name" | "access" | "item" | "result" | "fields" | "after">): void {
  if (after.length === 0) return;
  if (access === "read") fail(name, "読む操作は書いた後の反映先を持たない");
  after.forEach((a, index) => {
    const at = `書いた後の反映先の ${index + 1} 個目`;
    if (!READ_NAME.test(a.read)) fail(name, `${at}の読み出し（after.read）の名前の形が違う`);
    const path = afterPathOf(a.target);
    if (path === null) fail(name, `${at}の項目（after.target）は item.<項目> か result.item.<項目> で書く`);
    const from = path.side === "item" ? item : result;
    const segments = path.side === "item" ? [path.field] : ["item", path.field];
    if (!isPending(from) && schemasAt(from, segments).length === 0) {
      fail(name, `${at}の項目（after.target）が無い。item.<項目> なら入力アイテムに、result.item.<項目> なら成功結果の item に、その項目が必要`);
    }
    // ダミーは反映先の項目の文字列の値を対象の ID にするため、入力か成功結果のどの枝でも必ずある文字列であることを求める
    if (!isPending(from) && !isStringIdAt(from, segments)) {
      fail(name, `${at}の項目（after.target）が、入力アイテムか成功結果の item のどの枝でも必ずある文字列でない（対象の ID に使えない）`);
    }
    if (a.discriminator !== undefined) {
      if (!(fields instanceof z.ZodDiscriminatedUnion) || fields.def.discriminator !== a.discriminator) {
        fail(name, `${at}の判別値の項目（after.discriminator）が入力欄の判別の鍵でない`);
      }
      // 判別値はどの値も afterDiscriminatorToken で見本の名前に使える形になるため、ここでは形を照らさない
    }
    if (a.appendedRef !== undefined && !TARGET_ID.test(a.appendedRef)) fail(name, `${at}の足す行の参照先の項目（after.appendedRef）の名前の形が違う`);
  });
}

const TARGET_ID = new RegExp(`^${SEGMENT}$`);

// 対象自身の ID の項目は、一覧でない読む操作だけが持ち、アイテムと結果の item の両方にある。
// 誤って貼った秘密の値を生成のログに出さないため、診断には targetId の値を載せず、操作の名前と理由だけを書く
function checkTargetId({ name, access, verb, item, result, targetId }: Pick<OperationDef, "name" | "access" | "verb" | "item" | "result" | "targetId">): void {
  if (targetId === null) return;
  if (access !== "read" || verb === "list") fail(name, "対象自身の ID の項目は、一覧でない読む操作だけが持つ");
  if (!TARGET_ID.test(targetId)) fail(name, "対象自身の ID の項目の名前の形が違う");
  if (!isPending(item) && schemasAt(item, [targetId]).length === 0) fail(name, "対象自身の ID の項目がアイテムに無い");
  if (!isPending(result) && schemasAt(result, ["item", targetId]).length === 0) fail(name, "対象自身の ID の項目が結果の item に無い");
}

// 一覧の行自身の ID の項目は、一覧の操作だけが持ち、行の形にある。診断には値を載せない
function checkRowId(op: OperationDef): void {
  if (op.rowId === null) return;
  if (op.verb !== "list") fail(op.name, "一覧の行自身の ID の項目（rowId）は、一覧の操作だけが持つ");
  if (!TARGET_ID.test(op.rowId)) fail(op.name, "一覧の行自身の ID の項目（rowId）の名前の形が違う");
  const row = listRowShapeOf(op);
  if (row !== null && schemasAt(row, [op.rowId]).length === 0) fail(op.name, "一覧の行自身の ID の項目（rowId）が行の形に無い");
  // ダミーの書き込みと読み直しは行の ID を文字列で読むため、行のどの枝でも必ずある文字列であることを求める
  if (row !== null && !isStringIdAt(row, [op.rowId])) fail(op.name, "一覧の行自身の ID の項目（rowId）が、行の形のどの枝でも必ずある文字列でない");
}

// 見本の種類を照らす。役割別は持ち主とメンバーの両方、プロジェクト別は一覧だけ、書いた後は読む操作だけが持つ
function checkExampleKinds({ name, access, verb, examples }: Pick<OperationDef, "name" | "access" | "verb" | "examples">): void {
  if (examples === null) return;
  if (examples.byRole !== undefined && !(Array.isArray(examples.byRole.owner) && Array.isArray(examples.byRole.member))) {
    fail(name, "役割別の見本は owner と member の両方を配列で持つ");
  }
  if (examples.byProject !== undefined && verb !== "list") fail(name, "プロジェクト別の見本は一覧の操作だけが持つ");
  if (examples.after !== undefined) {
    if (access !== "read") fail(name, "書いた後の見本は読む操作だけが持つ");
    // 見本の名前に誤って置いた秘密の値が例外を通じて CI の記録に出ないよう、名前の値でなく位置を載せる
    Object.keys(examples.after).forEach((key, index) => {
      if (!AFTER_KEY.test(key)) fail(name, `書いた後の見本の名前の形が違う: ${index + 1} 個目`);
    });
  }
}

// 拒む見本を照らす。書き込みで、対象の ID をアイテムから取る反映先を持つ操作だけが持ち、理由はその操作のアイテムの失敗の理由に限る。
// 鍵（対象の ID）と値は例外に載せない（位置だけを載せる）
function checkRefusals(op: OperationDef): void {
  const refusals = op.examples?.refusals;
  if (refusals === undefined) return;
  if (op.access === "read") fail(op.name, "拒む見本は書き込みの操作だけが持つ");
  if (refusalTargetsOf(op).length === 0) fail(op.name, "拒む見本は、対象の ID をアイテムから取る反映先（item.<項目>）を持つ操作だけが持つ");
  const codes = new Set(itemReasonsOf(op).map((r) => r.code));
  Object.values(refusals).forEach((reason, index) => {
    if (!codes.has(reason)) fail(op.name, `拒む見本の理由が、この操作のアイテムの失敗の理由に無い: ${index + 1} 個目`);
  });
}

// 拒む見本の鍵と照らす、アイテムの反映先の項目
function refusalTargetsOf(op: Pick<OperationDef, "after">): AfterPath[] {
  return op.after.map((t) => afterPathOf(t.target)).filter((p): p is AfterPath => p !== null && p.side === "item");
}

// 書き込みのアイテムの対象が拒む見本にあれば、その理由のコード。無ければ null
export function refusalOf(op: Pick<OperationDef, "after">, refusals: Readonly<Record<string, string>> | null | undefined, item: unknown): string | null {
  if (refusals == null) return null;
  for (const path of refusalTargetsOf(op)) {
    const id = afterTargetIdOf(path, item, null);
    if (id !== null && Object.hasOwn(refusals, id)) return refusals[id] ?? null;
  }
  return null;
}

const FIELD_NAME = /^[a-z0-9_]+$/;

// アイテムの形の枝。z.object ならその 1 つ、z.union か z.discriminatedUnion ならその選択肢。
// 選択肢に z.object でないものがあれば、項目の有無を読めないため null
function itemBranchesOf(item: z.ZodType): z.ZodObject[] | null {
  const options: unknown[] = item instanceof z.ZodObject ? [item] : item instanceof z.ZodUnion || item instanceof z.ZodDiscriminatedUnion ? [...item.options] : [];
  if (options.length === 0 || !options.every((o) => o instanceof z.ZodObject)) return null;
  return options as z.ZodObject[];
}

// 定義に入れる同じ対象の決まり。違反は操作の名前と違反の種類だけを診断に出し、項目の名前を載せない
// （誤って貼った値を CI のログに残さない）
export function resolveSameTarget(name: string, access: Access, item: Shape, given: SameTarget | undefined): SameTarget {
  if (isPending(item)) {
    if (given !== undefined && given !== "item") fail(name, "形の未定の操作は同じ対象の決まりに項目の並びを持たない");
    return "item";
  }
  if (access === "read") {
    if (given !== undefined && given !== "item") fail(name, "読む操作は同じ対象の決まりに項目の並びを持たない（\"item\" だけ）");
    return "item";
  }
  if (given === undefined) fail(name, "形の決まった書く操作が同じ対象の決まりを持たない");
  const branches = itemBranchesOf(item);
  if (given === "item") {
    if (branches?.some((b) => Object.hasOwn(b.shape, "version")) === true) fail(name, "アイテムが照合の値 version を持つ操作は同じ対象の決まりを \"item\" にしない");
    return given;
  }
  if (given.length === 0) fail(name, "同じ対象の決まりの並びが空");
  if (new Set(given).size !== given.length) fail(name, "同じ対象の決まりの並びに同じ名前が 2 回ある");
  if (!given.every((f) => FIELD_NAME.test(f))) fail(name, "同じ対象の決まりの並びの名前の形が違う");
  if (given.includes("idempotency_key")) fail(name, "同じ対象の決まりの並びに冪等キーを置かない");
  if (branches === null) fail(name, "同じ対象の決まりの並びを照らせない。アイテムの形の枝はオブジェクトだけにする");
  if (!branches.every((b) => given.every((f) => Object.hasOwn(b.shape, f)))) fail(name, "同じ対象の決まりの並びの名前が、アイテムの形に無い枝がある");
  return given;
}

// 定義の印どうしを照らす。受け口と機能・読む操作が持てない印・全部か無かの上限・人だけの操作・委任・並び
type MarkFields = "name" | "verb" | "endpoint" | "features" | "access" | "humanOnly" | "missionClosed" | "closedInTab" | "mcpRead" | "delegationKind" | "allOrNothing" | "idempotencyKey" | "syncOutbound" | "order";
type MarkOp = Pick<OperationDef, MarkFields>;
const needsDelegation = (op: MarkOp): boolean => op.endpoint === "user" && op.humanOnly !== "always";

// 印の決まり。並びの順に照らし、最初に破った決まりで止める
const MARK_RULES: readonly (readonly [broken: (op: MarkOp) => boolean, message: string])[] = [
  [(op) => op.endpoint === "user" && op.features.length === 0, "受け口 user の操作は機能を 1 つ以上持つ"],
  [(op) => op.endpoint !== "user" && op.features.length > 0, "受け口 user でない操作は機能を持たない"],
  [(op) => op.access === "read" && op.idempotencyKey, "読む操作は冪等の鍵を持たない"],
  [(op) => op.access === "read" && op.allOrNothing !== null, "読む操作は全部か無かを持たない"],
  [(op) => op.access === "read" && op.syncOutbound, "読む操作は外へ働きかける印を持たない"],
  [(op) => op.missionClosed !== null && op.humanOnly !== "always", "ミッションの証明に閉じる印は、人だけの操作が持つ"],
  [(op) => op.closedInTab && op.humanOnly !== "always", "つないだタブに閉じる印は、人だけの操作が持つ"],
];
const DELEGATION_RULES: readonly (readonly [broken: (op: MarkOp) => boolean, message: string])[] = [
  [(op) => op.humanOnly === "always" && op.mcpRead === null, "人だけの操作は読み出しの道具を持つ"],
  [(op) => op.humanOnly === "never" && op.mcpRead !== null, "人だけでない操作は読み出しの道具を持たない"],
  [(op) => needsDelegation(op) && op.delegationKind === null, "委任から呼べる操作は委任の種類を持つ"],
  [(op) => !needsDelegation(op) && op.delegationKind !== null, "委任から呼べない操作は委任の種類を持たない"],
  [(op) => op.verb !== "list" && op.order !== null, "並びは list の操作だけが持つ"],
];

function checkMarks(op: MarkOp): void {
  for (const [broken, message] of MARK_RULES) if (broken(op)) fail(op.name, message);
  if (op.allOrNothing !== null) {
    const max = op.allOrNothing.maxItems;
    if (!Number.isInteger(max) || max < 1 || max > MAX_ITEMS) fail(op.name, `全部か無かの上限は 1〜${MAX_ITEMS} の整数: ${max}`);
  }
  for (const [broken, message] of DELEGATION_RULES) if (broken(op)) fail(op.name, message);
}

// 結果の照会の項目は冪等キーを持つ操作だけが持ち、アイテムの形にある。診断には項目の名前の値を載せない
function checkResultOnlyField({ name, idempotencyKey, item, resultOnlyField: field }: Pick<OperationDef, "name" | "idempotencyKey" | "item" | "resultOnlyField">): void {
  if (field === null) return;
  if (!idempotencyKey) fail(name, "結果の照会の項目は冪等キーを持つ操作だけが持つ");
  if (!isPending(item) && schemasAt(item, [field]).length === 0) fail(name, "結果の照会の項目がアイテムに無い");
}

// 指紋に入れない項目は、冪等キーと秘密の値を受ける印を持つ操作だけが持ち、アイテムの形にある。診断には項目の名前の値を載せない
function checkSecretFields({ name, idempotencyKey, secretInput, item, secretFields }: Pick<OperationDef, "name" | "idempotencyKey" | "secretInput" | "item" | "secretFields">): void {
  if (secretFields.length === 0) return;
  if (!idempotencyKey || !secretInput) fail(name, "指紋に入れない項目は、冪等キーを持ち、秘密の値を受ける操作だけが持つ");
  if (!isPending(item) && secretFields.some((field) => schemasAt(item, [field]).length === 0)) fail(name, "指紋に入れない項目がアイテムに無い");
}

const PATH_FIELD = /\{([a-z_]+)\}/g;

// 本人が押すページの path の {項目} は、どの枝のアイテムにも必ずある文字列の項目を指す
function checkMissionClosed({ name, missionClosed, item }: Pick<OperationDef, "name" | "missionClosed" | "item">): void {
  if (missionClosed === null || isPending(item)) return;
  for (const [, field = ""] of missionClosed.path.matchAll(PATH_FIELD)) if (!isStringIdAt(item, [field])) fail(name, `本人が押すページの path の項目がアイテムに無い: ${field}`);
}

// ミッションの証明に閉じる操作で、本人が押すページの path。要素から項目を取れなければ（形の誤りの要素だけの要求）トップページにする
export function missionClosedPath({ path }: MissionClosed, item: unknown): string {
  let missing = false;
  const filled = path.replace(PATH_FIELD, (_, field: string) => {
    const value = stringAt(item, field);
    if (value === null) missing = true;
    return encodeURIComponent(value ?? "");
  });
  return missing ? "/" : filled;
}

// 省いた項目の既定の値
const DEFAULTS = {
  endpoint: "user",
  features: [],
  humanOnly: "never",
  missionClosed: null,
  closedInTab: false,
  mcpRead: null,
  delegationKind: null,
  ownerOnly: false,
  allOrNothing: null,
  idempotencyKey: false,
  resultOnlyField: null,
  secretFields: [],
  onceOnly: [],
  fields: null,
  after: [],
  targetId: null,
  rowId: null,
  secretInput: false,
  syncOutbound: false,
  periodic: false,
  reasons: [],
  auditKeys: [],
  order: null,
  examples: null,
} as const satisfies Partial<OperationInput<string, Shape, ResultShape>>;
type FilledInput<N extends string, I extends Shape, R extends ResultShape> = OperationInput<N, I, R> & Required<Pick<OperationInput<N, I, R>, keyof typeof DEFAULTS>>;

// 入力に既定の値を埋める。undefined を渡した項目は、省いたのと同じに扱う
function fillDefaults<N extends string, I extends Shape, R extends ResultShape>(def: OperationInput<N, I, R>): FilledInput<N, I, R> {
  const given = Object.fromEntries(Object.entries(def).filter(([, value]) => value !== undefined)) as OperationInput<N, I, R>;
  return { ...DEFAULTS, ...given };
}

// 印を照らし、HTTP の経路と既定の値を足した定義を返す。印が食い違えば投げる（モジュールの読み込みで落ちる）
export function defineOperation<N extends string, I extends Shape, R extends ResultShape>(def: OperationInput<N, I, R>): OperationDef<N, I, R> {
  const given = fillDefaults(def);
  const { entity, verb, route } = splitName(given.name, given.endpoint);
  // 既定の値を埋めた中間の値。各検査はここから必要な項目だけを読む。sameTarget は検査の後に決めるので、ここでは定義の鍵の順を保つ場所だけを取る
  const filled = {
    name: given.name,
    entity,
    verb,
    endpoint: given.endpoint,
    route,
    features: given.features,
    access: given.access,
    humanOnly: given.humanOnly,
    missionClosed: given.missionClosed,
    closedInTab: given.closedInTab,
    mcpRead: given.mcpRead,
    delegationKind: given.delegationKind,
    ownerOnly: given.ownerOnly,
    allOrNothing: given.allOrNothing,
    idempotencyKey: given.idempotencyKey,
    sameTarget: given.sameTarget,
    resultOnlyField: given.resultOnlyField,
    secretFields: given.secretFields,
    onceOnly: given.onceOnly,
    item: given.item,
    result: given.result,
    fields: given.fields,
    after: given.after,
    targetId: given.targetId,
    rowId: given.rowId,
    secretInput: given.secretInput,
    syncOutbound: given.syncOutbound,
    periodic: given.periodic,
    reasons: given.reasons,
    auditKeys: given.auditKeys,
    order: given.order,
    examples: given.examples,
    description_en: given.description_en ?? `${verb} ${entity}`,
    owner: given.owner,
  };

  checkMarks(filled);
  checkReasons(filled);
  checkResult(filled);
  checkOnceOnly(filled);
  checkResultOnlyField(filled);
  checkSecretFields(filled);
  checkMissionClosed(filled);
  checkFields(filled);
  checkAfter(filled);
  checkTargetId(filled);
  checkExampleKinds(filled);
  const sameTarget = resolveSameTarget(filled.name, filled.access, filled.item, given.sameTarget);

  const built: OperationDef<N, I, R> = { ...filled, sameTarget };
  checkRowId(built);
  checkRefusals(built);
  return built;
}

// どの値も通さない形と、受け持つ子の番号
export function pendingShape(owner: IssueNumber): PendingShape {
  return { kind: "pending", owner, schema: z.never() };
}

export function isPending(shape: z.ZodType | PendingShape): shape is PendingShape {
  return !(shape instanceof z.ZodType) && shape.kind === "pending";
}

// 成功の要素の結果の封筒。strictObject で組み、封筒の余分なキー（reason など）を拒む。item はオブジェクトの形だけを型で受ける
export function okItem<R extends ItemObjectShape>(item: R): z.ZodObject<{ ok: z.ZodLiteral<true>; item: R }, z.core.$strict> {
  return z.strictObject({ ok: z.literal(true), item });
}

export function okList<R extends z.ZodType>(
  item: R,
): z.ZodObject<{ ok: z.ZodLiteral<true>; items: z.ZodArray<R>; next_cursor: z.ZodNullable<z.ZodString> }, z.core.$strict> {
  return z.strictObject({ ok: z.literal(true), items: z.array(item), next_cursor: z.string().nullable() });
}

// 理由 1 つの失敗の要素の結果。status と reason を z.literal で縛る
export type FailureBranch<D extends ReasonDef> = z.ZodObject<
  {
    ok: z.ZodLiteral<false>;
    status: z.ZodLiteral<D["status"]>;
    reason: z.ZodLiteral<D["code"]>;
    fields: z.ZodOptional<z.ZodArray<z.ZodString>>;
  },
  z.core.$strict
>;

export type ItemFailureSchema<RS extends readonly [ReasonDef, ...ReasonDef[]]> = z.ZodDiscriminatedUnion<
  { -readonly [K in keyof RS]: FailureBranch<RS[K]> },
  "reason"
>;

// 理由ごとのオブジェクトを、reason を判別の鍵にした和にする
export function itemFailure<const RS extends readonly [ReasonDef, ...ReasonDef[]]>(reasons: RS): ItemFailureSchema<RS> {
  const branches = reasons.map((r) =>
    z.strictObject({
      ok: z.literal(false),
      status: z.literal(r.status),
      reason: z.literal(r.code),
      fields: z.array(z.string()).optional(),
      // 本人が押すページの URL。ミッションの証明を断ったときだけ付く
      ...(r.code === "human_only" ? { url: z.url().optional() } : {}),
    }),
  );
  const [first, ...rest] = branches;
  if (first === undefined) throw new OperationDefinitionError("失敗の要素の理由が空");
  return z.discriminatedUnion("reason", [first, ...rest]) as unknown as ItemFailureSchema<RS>;
}

// その操作で起きうる要素の理由。ITEM_REASONS のうち空にならない always の 3 つを必ず含む。
// 意図した妥協: 型引数 _Op は使わず、要素を ReasonDef に広げる。このため ResultOf の失敗の側の reason は string になり、
// 呼び手は reason のリテラルで絞り込めない。理由ごとの status と reason の組は、itemFailure が実行の時に作る zod の和が縛る。
// 型引数は、操作ごとの理由をリテラルで残す形へ後で絞っても呼び手の書き方が変わらないように置いている（docs/nd-factory/detail/contracts.md の「操作の形」の ReasonsOf）
export type ReasonsOf<_Op extends OperationDef = OperationDef> = readonly [ReasonDef, ...ReasonDef[]];

export function itemReasonsOf<Op extends OperationDef>(op: Op): ReasonsOf<Op> {
  const applies = (r: ReasonDef): boolean => {
    switch (r.when) {
      case "always":
        return true;
      case "write":
        return op.access === "write";
      case "idempotency":
        return op.idempotencyKey;
      case "all_or_nothing":
        return op.allOrNothing !== null;
      case "human_only_per_item":
        return op.humanOnly === "per_item" || op.missionClosed?.when === "per_item";
    }
  };
  const [first, ...rest] = [...ITEM_REASONS.filter(applies), ...op.reasons];
  if (first === undefined) throw new OperationDefinitionError(`${op.name}: 要素の理由が空`);
  return [first, ...rest];
}

// 入力欄の形に、ルートの ID・照合の値・冪等の鍵の項目を足したアイテムの形。判別つきの union は枝ごとに足す
// （zod の pick と extend は判別つきの union を受けないため、union へは掛けない）
export type ItemOfFields<F extends FieldsShape, E extends z.ZodRawShape> =
  F extends z.ZodDiscriminatedUnion<infer O extends readonly z.ZodObject[]>
    ? z.ZodDiscriminatedUnion<{ -readonly [K in keyof O]: z.ZodObject<O[K]["shape"] & E, z.core.$strict> }>
    : F extends z.ZodObject
      ? z.ZodObject<F["shape"] & E, z.core.$strict>
      : never;

export function itemWith<F extends FieldsShape, E extends z.ZodRawShape>(fields: F, extra: E): ItemOfFields<F, E> {
  const extraKeys = Object.keys(extra);
  const join = (o: z.ZodObject): z.ZodObject => {
    const overlap = extraKeys.filter((k) => Object.hasOwn(o.shape, k));
    if (overlap.length > 0) throw new OperationDefinitionError(`アイテムに足す項目が入力欄と重なる: ${overlap.join("・")}`);
    return z.strictObject({ ...o.shape, ...extra });
  };
  if (fields instanceof z.ZodDiscriminatedUnion) {
    const [first, ...rest] = (fields.options as readonly z.ZodObject[]).map(join);
    if (first === undefined) throw new OperationDefinitionError("入力欄の判別つきの union の枝が空");
    return z.discriminatedUnion(fields.def.discriminator, [first, ...rest]) as unknown as ItemOfFields<F, E>;
  }
  if (!(fields instanceof z.ZodObject)) throw new OperationDefinitionError("入力欄の形は strictObject か、strictObject だけの判別つきの union で書く");
  return join(fields) as unknown as ItemOfFields<F, E>;
}

// その操作でその理由のコードが「権限の喪失を示さない」印を持つか。操作が持たない理由は偽
export function keepsAccessReason(op: OperationDef, code: string): boolean {
  return itemReasonsOf(op).find((r) => r.code === code)?.keepsAccess === true;
}

// 結果の和の成功の選択肢。形の未定は外す
export type ResultShapeOf<Op extends OperationDef> = Exclude<Op["result"], PendingShape>;

export type ResultSchemaOf<Op extends OperationDef> = z.ZodDiscriminatedUnion<[ResultShapeOf<Op>, ItemFailureSchema<ReasonsOf<Op>>], "ok">;

// その操作の要素の結果の zod。成功と失敗を ok で分け、失敗の側は itemFailure の和を 1 つの要素として入れる
export function resultSchemaOf<Op extends OperationDef>(op: Op): ResultSchemaOf<Op> {
  const result = op.result;
  if (isPending(result)) throw new OperationDefinitionError(`${op.name}: 結果の形が未定（${result.owner}）`);
  const failure = itemFailure(itemReasonsOf(op));
  // 成功の側は ok を z.literal(true) で持つ封筒だけが来る（型の SuccessEnvelope と defineOperation の checkResult が縛る）。型の上の和は宣言の ResultSchemaOf で出す
  const options = [result, failure] as unknown as readonly [z.core.$ZodTypeDiscriminable, z.core.$ZodTypeDiscriminable];
  return z.discriminatedUnion("ok", options) as unknown as ResultSchemaOf<Op>;
}

// 要素の型と要素の結果の型
export type ItemOf<Op extends OperationDef> = Op["item"] extends z.ZodType ? z.infer<Op["item"]> : never;
export type ResultOf<Op extends OperationDef> = z.infer<ResultSchemaOf<Op>>;
