import { describe, expect, it, vi } from "vitest";
import { s3Declarations } from "../../src/modules/machines/response-declarations.ts";

// 配布キーの切り替えの宣言を、アプリのスタックが置いたオブジェクトから読む（docs/nd-factory/detail/machine-security.md の「配布キーを替える」）

const bodyOf = (text: string) => ({ Body: { transformToString: async () => text } });

describe("配布キーの切り替えの宣言の読み手", () => {
  it("先頭の応答キーの証明を除いた宣言を返し、実行環境の間は読み直さない", async () => {
    const send = vi.fn(async () => bodyOf("cert,old-by-a,new-by-b\n"));
    const read = s3Declarations({ send } as never, "amzn-s3-demo-bucket", "downloads/nd-response-chain.txt");
    expect(await read()).toBe("old-by-a,new-by-b");
    expect(await read()).toBe("old-by-a,new-by-b");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]).toMatchObject([{ input: { Bucket: "amzn-s3-demo-bucket", Key: "downloads/nd-response-chain.txt" } }]);
  });

  it("宣言がまだ無ければ空を返す", async () => {
    for (const text of ["cert", ""]) expect(await s3Declarations({ send: async () => bodyOf(text) } as never, "amzn-s3-demo-bucket", "k")()).toBe("");
  });

  it("読めなければ投げ、控えずに次の呼び出しで読み直す", async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error("AccessDenied")).mockResolvedValueOnce(bodyOf("cert,a,b"));
    const read = s3Declarations({ send } as never, "amzn-s3-demo-bucket", "k");
    await expect(read()).rejects.toThrow("AccessDenied");
    expect(await read()).toBe("a,b");
  });
});
