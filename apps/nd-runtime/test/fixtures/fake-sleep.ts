import { writeFile } from "node:fs/promises";
import { join } from "node:path";

/** 手順（session.sh）が待つ `sleep` を、ほとんど待たない偽物に替える。`bin` は PATH の先頭に置くフォルダ。手順は上限を秒でなく回数で数えるので、判断は変わらない */
export const placeFakeSleep = async (bin: string): Promise<void> => await writeFile(join(bin, "sleep"), "#!/bin/sh\nexec /bin/sleep 0.01\n", { mode: 0o755 });
