// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 検索の元の写しを、読んだ版を条件に置き換える呼び出し（#2963。横断の部品に S3 の呼び出しは無い）
import { GetObjectCommand, NoSuchKey, PutObjectCommand, type S3Client, S3ServiceException } from "@aws-sdk/client-s3";
import type { CatalogCopies } from "./catalog.ts";

// 検索の元の写しの置き場（docs/nd-factory/plugin-catalog.md）。元ごとに 1 つの JSON を置く

const keyOf = (source: string): string => `${source}.json`;
// 条件が外れたとき（412）と、同じキーへの書き込みが重なったとき（409）
const LOST = [409, 412];

async function* linesOf(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of chunks) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = lines.pop()!;
    yield* lines;
  }
  if (rest !== "") yield rest;
}

export function createCatalogCopies(client: Pick<S3Client, "send">, bucket: string): CatalogCopies {
  const open = async (source: string) => {
    try {
      const { Body, ETag } = await client.send(new GetObjectCommand({ Bucket: bucket, Key: keyOf(source) }));
      if (Body === undefined || ETag === undefined) throw new Error("検索の元の写しに中身か版が無い");
      return { body: Body, tag: ETag };
    } catch (error) {
      if (error instanceof NoSuchKey) return null;
      throw error;
    }
  };
  return {
    read: async (source) => {
      const found = await open(source);
      return found === null ? null : { text: await found.body.transformToString(), tag: found.tag };
    },
    readLines: async (source) => {
      const found = await open(source);
      // Node.js の SDK の本文は、バイト列の流れ（Readable）である
      return found === null ? null : { lines: linesOf(found.body as AsyncIterable<Uint8Array>), tag: found.tag };
    },
    replace: async (source, text, tag) => {
      try {
        const { ETag } = await client.send(new PutObjectCommand({ Bucket: bucket, Key: keyOf(source), Body: text, ContentType: "application/json", ...(tag === null ? { IfNoneMatch: "*" } : { IfMatch: tag }) }));
        if (ETag === undefined) throw new Error("置いた写しに版が無い");
        return ETag;
      } catch (error) {
        if (error instanceof S3ServiceException && LOST.includes(error.$metadata.httpStatusCode ?? 0)) return null;
        throw error;
      }
    },
  };
}
