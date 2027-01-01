/** `docker system df` の大きさ（`15.46GB`・`0B`・`1.2kB`。Docker は 1000 の桁で書く） */
export function parseDockerSize(text: string): number | null {
  const m = /^([\d.]+)\s*([kMGTP]?)B$/.exec(text.trim());
  if (m === null) return null;
  const power = { "": 0, k: 1, M: 2, G: 3, T: 4, P: 5 }[m[2] as "" | "k" | "M" | "G" | "T" | "P"];
  return Math.round(Number(m[1]) * 1000 ** power);
}
