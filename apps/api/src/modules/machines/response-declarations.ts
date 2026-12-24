// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 配布キーの切り替えの宣言を読む（横断の部品に S3 の呼び出しは無い）
import { GetObjectCommand, type S3Client } from "@aws-sdk/client-s3";

// 配布キーの切り替えの宣言（docs/nd-factory/detail/machine-security.md の「配布キーを替える」）。宣言は替えるたびに積み上がり、
// 関数の環境変数の上限（合計 4 KB）に収まらないので、アプリのスタックが置いたオブジェクト（パラメーター ResponseKeyChain の値そのもの）から読む。
// 中身は「応答キーの証明,宣言,宣言,…」で、先頭の証明を除いた残りを返す。読めたら実行環境の間は控え、読めなければ控えずに次の応答で読み直す

export function s3Declarations(client: Pick<S3Client, "send">, bucket: string, key: string): () => Promise<string> {
  let held: Promise<string> | null = null;
  const read = async (): Promise<string> => {
    const { Body } = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    if (Body === undefined) throw new Error("配布キーの切り替えの宣言のオブジェクトに中身が無い");
    const chain = (await Body.transformToString()).trim();
    const comma = chain.indexOf(",");
    return comma < 0 ? "" : chain.slice(comma + 1);
  };
  return () => {
    held ??= read().catch((error: unknown) => {
      held = null;
      throw error;
    });
    return held;
  };
}
