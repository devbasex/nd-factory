import { z } from "zod";

// Release Manifest（docs/nd-factory/release-channels.md の「Release Manifest」）。リリース 1 つにつき 1 つ作る、部品の版と照合する値の一覧。
// 配布キーで署名して公開の置き場に置くので、公開してよい値だけを持つ。イメージの置き場の名前などインフラの値は載せない。
// 形を変えるときは項目を足すだけにし、format 1 の項目の意味を変えない。長く止まっていた PC も読むので、知らない項目は読み捨てる
// （strictObject にしない）

/** 2 つのチャンネルを通した番号。新しいかは、これだけで比べる */
const sequence = z.int().min(1);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const commit = z.string().regex(/^[0-9a-f]{40}$/);
/** 見せる番号。SemVer（`12.21.0`・`12.21.1-dev.5`）か、替えるまでの年月日の番号（`2026.12.28-0524`） */
const number = z.string().regex(/^\d+\.\d+\.\d+(?:-(?:dev\.\d+|\d{4}))?$/);
const partVersion = z.string().regex(/^\d+\.\d+\.\d+(?:-dev\.\d+)?$/);
/** データの形の番号 */
const dataForm = z.int().min(1);

/** content は版の文字列を除いた中身の要約値。前の Release Manifest と同じなら、版も SHA-256 も前のまま引き継ぐ */
const file = { version: partVersion, content: sha256, sha256 };

const builtComponents = z.object({
  runtime: z.object(file),
  runtime_container: z.object({ ...file, protocol: z.int().min(1) }),
  /** 前もって組み立てたイメージを置かない設置には無い */
  session_image: z.object({ digest: z.string().regex(/^sha256:[0-9a-f]{64}$/) }).optional(),
  ndf: z.object({ version: partVersion, tag: z.string().regex(/^ndf--v[0-9.]+$/), commit }),
  browser_extension: z.object({ version: z.string().regex(/^\d+(?:\.\d+){1,3}$/) }),
});

/** 今のコードが保存する形の番号と、読める範囲。反映が Release Manifest に書き、nd ランタイムが、渡された版が状態ディレクトリを読めるかを決めるのに使う */
export const DATA_FORMS = { writes: 1, reads: { from: 1, to: 1 } } as const;

const data = z.object({ writes: dataForm, reads: z.object({ from: dataForm, to: dataForm }) });
/** 一緒に動かしてよい、前の Release Manifest の通し番号 */
const accepts = z.object({ front: z.array(sequence), runtime: z.array(sequence) });

/** 合成のときに決まる分。アプリのスタックがテンプレートに書き、反映のステージが残り（番号・時刻・コミット）を足して署名する */
export const releaseDraftSchema = z.object({ components: builtComponents, accepts, data, floors: z.object({ runtime: sequence }) });
export type ReleaseDraft = z.infer<typeof releaseDraftSchema>;

/** 通し番号を取った印の中身。取るときに 1 回だけ書く */
export const releaseClaimSchema = z.object({ number, commit, created_at: z.iso.datetime() });
export type ReleaseClaim = z.infer<typeof releaseClaimSchema>;

const releaseChannel = z.enum(["stable", "dev"]);
export type ReleaseChannel = z.infer<typeof releaseChannel>;

export const releaseManifestSchema = z.object({
  format: z.literal(1),
  number,
  channel: releaseChannel,
  sequence,
  created_at: z.iso.datetime(),
  components: builtComponents.extend({ service: z.object({ commit }) }),
  accepts,
  data,
  /** stable は、作ったときの stable の通し番号。stable がまだ無ければ 0 */
  floors: z.object({ stable: z.int().min(0), runtime: sequence }),
});
export type ReleaseManifest = z.infer<typeof releaseManifestSchema>;
