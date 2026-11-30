// 生成を止める誤り。generate.ts と artifacts.ts の両方が投げる。
// generate.ts は artifacts.ts を呼ぶときに読むため、artifacts.ts から generate.ts を読むと読み込みが互いを待って止まる。型はここに置く
export class GenerateError extends Error {
  override name = "GenerateError";
}
