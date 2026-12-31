import type { Page } from "playwright-core";
import type { z } from "zod";
import type { ToolArguments } from "../cipher.ts";

// ログインの型のコネクタの、道具ごとの決めた手順（docs/nd-factory/connector-connections.md の「ブラウザーの関数」）

/** 手順が使う口。どちらも、決めた見出しが無ければ「読めない」で手順を終える */
export type ProcedureSteps = {
  readonly page: Page;
  /** サービスの中のページを開き、決めた見出しが出るまで待つ */
  readonly open: (path: string, heading: string) => Promise<void>;
  /** 押した後などに、決めた見出しが出るまで待つ */
  readonly heading: (text: string) => Promise<void>;
};

type LoginProcedure = {
  /** 返す項目。ここに無い項目は落とし、形に合わなければ「読めない」にする */
  readonly result: z.ZodObject;
  readonly run: (steps: ProcedureSteps, args: ToolArguments) => Promise<unknown>;
};

/** コネクタの id ごとの、道具の名前と手順 */
export type LoginProcedures = Readonly<Record<string, Readonly<Record<string, LoginProcedure>>>>;

/** 用意した手順。種類の宣言（packages/contracts/data/connectors.json）と一緒に足す */
export const LOGIN_PROCEDURES: LoginProcedures = {};
