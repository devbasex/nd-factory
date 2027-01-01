// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- フロントの置き場の一覧と、消す呼び出し（#2710。横断の部品に S3 の呼び出しは無い）
import { DeleteObjectsCommand, GetObjectCommand, NoSuchKey, paginateListObjectsV2, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { StoredFile, WebFileStore } from "./purge.ts";

// 1 回の DeleteObjects が受ける数の上限
const DELETE_LIMIT = 1000;

export function createWebFileStore(client: S3Client, bucket: string): WebFileStore {
  const readText = async (Key: string): Promise<string | null> => {
    try {
      const { Body } = await client.send(new GetObjectCommand({ Bucket: bucket, Key }));
      return (await Body?.transformToString()) ?? null;
    } catch (error) {
      if (error instanceof NoSuchKey) return null;
      throw error;
    }
  };
  return {
    list: async () => {
      const files: StoredFile[] = [];
      for await (const page of paginateListObjectsV2({ client }, { Bucket: bucket })) {
        for (const { Key, LastModified } of page.Contents ?? []) if (Key !== undefined && LastModified !== undefined) files.push({ key: Key, modifiedMs: LastModified.getTime() });
      }
      return files;
    },
    readText,
    readJson: async (key) => JSON.parse((await readText(key)) ?? "null") as unknown,
    writeJson: async (Key, value) => void (await client.send(new PutObjectCommand({ Bucket: bucket, Key, Body: JSON.stringify(value), ContentType: "application/json" }))),
    remove: async (keys) => {
      for (let at = 0; at < keys.length; at += DELETE_LIMIT) {
        const { Errors } = await client.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys.slice(at, at + DELETE_LIMIT).map((Key) => ({ Key })), Quiet: true } }));
        // 一部だけ消せないときも、応答は成功で返る
        if (Errors !== undefined && Errors.length > 0) throw Object.assign(new Error(`消せないファイルがある: ${Errors[0]?.Code ?? "unknown"}`), { name: "WebFilesNotRemoved" });
      }
    },
  };
}
