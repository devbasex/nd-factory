import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** 作り物の `/proc` のプロセス 1 つ。`comm` を省くと、引数の 1 つ目の名前にする */
export type FakeProcess = { readonly pid: number; readonly parent: number; readonly args: readonly string[]; readonly comm?: string; readonly started?: string };

/** プロセスを root の下に置く。fd は、開いているファイルか、借りる `fd` のディレクトリ */
export async function addFakeProcess(root: string, { pid, parent, args, comm = args[0]?.split("/").at(-1) ?? "", started = String(pid * 10) }: FakeProcess, fd: { readonly files?: readonly string[]; readonly dir?: string } = {}): Promise<void> {
  const dir = join(root, String(pid));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "comm"), `${comm}\n`);
  await writeFile(join(dir, "cmdline"), args.map((arg) => `${arg}\0`).join(""));
  // 3 つ目の欄が状態、4 つ目が親、22 番目が始まった時刻の印
  await writeFile(join(dir, "stat"), `${pid} (${comm}) S ${parent} ${Array(17).fill("0").join(" ")} ${started} 0 0\n`);
  if (fd.dir !== undefined) return await symlink(fd.dir, join(dir, "fd"));
  await mkdir(join(dir, "fd"), { recursive: true });
  for (const [i, file] of (fd.files ?? []).entries()) await symlink(file, join(dir, "fd", String(i + 3)));
}
