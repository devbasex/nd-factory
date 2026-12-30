import { isAtRest, type LocalEnvRecord, readLocalEnvRecords, writeLocalEnvRecords } from "./records.ts";

export type Book = Awaited<ReturnType<typeof openBook>>;
/** 検証環境の覚え書き。変えるたびに `dir` へ書く */
export async function openBook(dir: string, now: () => number) {
  // 止まった時刻の無い前の形の覚え書きは、読んだ時から数える
  const records = new Map((await readLocalEnvRecords(dir)).map((record) => [record.name, { ...record, stopped_at: isAtRest(record) ? (record.stopped_at ?? now()) : null }]));

  // 書けなくても、動いている間はメモリの値で判定する
  let saving: Promise<unknown> = Promise.resolve();
  const save = async (): Promise<void> => {
    saving = saving.then(async () => await writeLocalEnvRecords(dir, [...records.values()]));
    await saving;
  };
  /** 止まった時刻は、止まったときにここで決める */
  const put = async (record: LocalEnvRecord): Promise<void> => {
    const before = records.get(record.name);
    const wasAtRest = before !== undefined && isAtRest(before);
    records.set(record.name, { ...record, stopped_at: isAtRest(record) ? (wasAtRest ? before.stopped_at : now()) : null });
    await save();
  };
  const patch = async (name: string, fields: Partial<LocalEnvRecord>): Promise<void> => {
    const record = records.get(name);
    if (record !== undefined) await put({ ...record, ...fields });
  };
  const forget = async (name: string): Promise<void> => {
    records.delete(name);
    await save();
  };
  const markUsed = async (name: string, atMs: number): Promise<void> => {
    const record = records.get(name);
    if (record?.phase === "running" && record.used_at < atMs) await patch(name, { used_at: atMs });
  };
  return { records: records as ReadonlyMap<string, LocalEnvRecord>, put, patch, forget, markUsed };
}
