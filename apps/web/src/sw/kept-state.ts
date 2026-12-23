import { useEffect, useState } from "react";
import { keepOnSwitch, keptView } from "./kept-view.ts";

/** 新しい版への切り替えをまたいで残す、フロントの並べ方と絞り込み。平文で置くので、人が書いた文と秘密には使わない */
export function useKeptState<T>(name: string, initial: T): [T, (value: T | ((before: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => keptView<T>(name) ?? initial);
  useEffect(() => keepOnSwitch(name, () => value), [name, value]);
  return [value, setValue];
}
