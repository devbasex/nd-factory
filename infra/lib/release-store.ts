import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RELEASE_CLAIMS_PREFIX } from "@nd-factory/contracts/release-files";
import { type AwsCli, awsJson, errorCode } from "./deploy-guard.ts";

// Release Manifest の置き場（フロントの配信のバケットの releases/）の読み書き。書くのは、同じ名前が無いときだけである

export type ReleaseStore = {
  /** 取られた通し番号のうち最大のもの。まだ無ければ 0 */
  lastSequence: () => Promise<number>;
  read: (key: string) => Promise<string>;
  /** 同じ名前が無いときだけ書く。先に書かれていれば、書かずに false を返す */
  create: (key: string, body: string, contentType: string) => Promise<boolean>;
};

// 同じ名前がもうあるか、同時の書き込みとぶつかった
const TAKEN = ["PreconditionFailed", "ConditionalRequestConflict"];

export function releaseStore({ bucket, account, region }: { bucket: string; account: string; region: string }, aws: AwsCli): ReleaseStore {
  const place = ["--bucket", bucket, "--expected-bucket-owner", account, "--region", region];
  const withFile = async <T>(use: (path: string) => Promise<T>): Promise<T> => {
    const work = await mkdtemp(join(tmpdir(), "nd-release-"));
    try {
      return await use(join(work, "body"));
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  };
  return {
    async lastSequence() {
      const keys = await awsJson<string[] | null>(aws, ["s3api", "list-objects-v2", ...place, "--prefix", RELEASE_CLAIMS_PREFIX, "--query", "Contents[].Key"]);
      return (keys ?? []).reduce((last, key) => Math.max(last, Number(/\/(\d+)\.json$/.exec(key)?.[1] ?? 0)), 0);
    },
    read: (key) =>
      withFile(async (path) => {
        await awsJson(aws, ["s3api", "get-object", ...place, "--key", key, path]);
        return await readFile(path, "utf8");
      }),
    create: (key, body, contentType) =>
      withFile(async (path) => {
        await writeFile(path, body);
        const result = await aws(["s3api", "put-object", ...place, "--key", key, "--body", path, "--content-type", contentType, "--if-none-match", "*", "--output", "json"]);
        if (result.status === 0) return true;
        const code = errorCode(result.stderr);
        if (TAKEN.includes(code)) return false;
        throw new Error(`Release Manifest の置き場に書けない（${code}）`);
      }),
  };
}
