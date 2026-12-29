import { type KidsStage, kidsStage } from "@nd-factory/contracts/values";

// 生まれた年と月から、子どもの学年と段を決める（docs/nd-factory/kids-mode.md の「学年を決める」）

/** 小学 2 年から中学 3 年まで。1〜6 が小学、7〜9 が中学 */
export type SchoolGrade = 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

const STAGE_OF_GRADE: Readonly<Record<SchoolGrade, KidsStage>> = {
  2: "g2",
  3: "g3",
  4: "g4",
  5: "g5",
  6: "g6",
  7: "junior_first",
  8: "junior_first",
  9: "junior_first",
};

const APRIL = 4;
const JAPAN_OFFSET_MS = 9 * 60 * 60 * 1000;

// 日本の時刻で、4 月に始まる年度
function schoolYearOf(at: Date): number {
  const japan = new Date(at.getTime() + JAPAN_OFFSET_MS);
  return japan.getUTCMonth() + 1 >= APRIL ? japan.getUTCFullYear() : japan.getUTCFullYear() - 1;
}

const isTarget = (grade: number): grade is SchoolGrade => Object.hasOwn(STAGE_OF_GRADE, grade);

/**
 * 時刻 `at` の学年。小学 2 年に満たない子と、中学を卒業した後の年度は、対象の外なので null。
 * 日を聞かないので、4 月生まれは 4 月 2 日以後の生まれとして扱う
 */
export function schoolGradeOf(birth: { readonly year: number; readonly month: number }, at: Date): SchoolGrade | null {
  const entered = birth.year + (birth.month >= APRIL ? 7 : 6);
  const grade = schoolYearOf(at) - entered + 1;
  return isTarget(grade) ? grade : null;
}

/** 学年から決まる段。中学生は「初めて」から始める */
export const stageOfGrade = (grade: SchoolGrade): KidsStage => STAGE_OF_GRADE[grade];

/** その学年の子に選べる段か。4 月 1 日生まれなどのずれを直せるよう、学年から決まる段の 1 つ上か下まで */
export const stageFitsGrade = (stage: KidsStage, grade: SchoolGrade): boolean => {
  const order = kidsStage.options;
  return Math.abs(order.indexOf(stage) - order.indexOf(stageOfGrade(grade))) <= 1;
};
