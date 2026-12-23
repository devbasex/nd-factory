// 非同期に読んだ値を、effect の片付け（ページを離れた・読むものが変わった）までだけ受け取る。片付けの後に届いた値と失敗は捨てる。
// 返す関数を effect の片付けに使う。failed を省くと、失敗しても今の値のままにする
export function untilCleanup<T>(reading: Promise<T>, done: (value: T) => void, failed: () => void = () => {}): () => void {
  let alive = true;
  void reading.then(
    (value) => {
      if (alive) done(value);
    },
    () => {
      if (alive) failed();
    },
  );
  return () => {
    alive = false;
  };
}
