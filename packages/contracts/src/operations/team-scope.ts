import { z } from "zod";
import { idOf } from "../ids.ts";

// チームの設定を読む操作のアイテム（usage.get・execution_settings.get）。チームの ID だけで指し、認可はチームの操作として
// 主体の席で判定する（docs/nd-factory/detail/api.md の「認可」。席の無いチームは 404）。スプリントを始める画面（R4）は、
// 枠が読む projects.list の行から、そのプロジェクトの今の割り当て先のチームを取って指す。
// 値はチームに割り当てたプロジェクトの全部を合わせたものなので、委任の主体は、そのチームに今割り当てたプロジェクトが
// 1 件以上あり、その全部が委任の範囲に入るときだけ通す（core の authorize。範囲の外のプロジェクトが 1 つでもあるとき、
// 0 件のときは 404）。
// プロジェクトの ID で指す形は持たない。プロジェクトが見えるかで通すと、1 つのプロジェクトに絞った委任が範囲の外の
// プロジェクトも合わせたチームの月の使った額・上限額・既定の設定を読めてしまうため
export const teamScopeItem = z.strictObject({ team_id: idOf("team") });

// teams.list の見本のチーム
export const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
