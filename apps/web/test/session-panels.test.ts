// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { type PanelInput, sessionPanels } from "../src/app/session-panels.ts";

// パネルの中身は app/panels/ のファイルから集めるので、型の検査では欠けが分からない。枠の口の型と照らす

const SRC = resolve(import.meta.dirname, "../src");
const PANEL_FILES = import.meta.glob<(input: PanelInput) => object>("../src/app/panels/*.tsx", { eager: true, import: "panelOf" });

/** 中身を描く口は、描く時まで入力を読まない */
const INPUT = {} as PanelInput;

/** ファイルにある型の宣言 */
function typeNamed(file: string, name: string): ts.TypeNode {
  const source = ts.createSourceFile(file, readFileSync(resolve(SRC, file), "utf8"), ts.ScriptTarget.Latest, true);
  const found = source.statements.find((s): s is ts.TypeAliasDeclaration => ts.isTypeAliasDeclaration(s) && s.name.text === name);
  if (found === undefined) throw new Error(`${file} に ${name} が無い`);
  return found.type;
}

function membersOf(type: ts.TypeNode): string[] {
  if (ts.isTypeLiteralNode(type)) return type.members.map((member) => member.name!.getText());
  if (ts.isUnionTypeNode(type)) return type.types.map((one) => ((one as ts.LiteralTypeNode).literal as ts.StringLiteral).text);
  throw new Error(`読めない型: ${type.getText()}`);
}

describe("パネルの中身", () => {
  it("枠の口のうち、枠が決める値のほかをすべて、どれか 1 つのファイルだけが持つ", () => {
    const facts = membersOf(typeNamed("app/session-panels.ts", "FrameFact"));
    const drawn = membersOf(typeNamed("ui/frame/frame-chat.tsx", "FrameSessions")).filter((name) => !facts.includes(name));
    expect(drawn).toContain("render");
    expect(Object.values(PANEL_FILES).flatMap((panelOf) => Object.keys(panelOf(INPUT))).sort()).toEqual(drawn.sort());
  });

  it("集めたものが、どのファイルの口も持つ", () => {
    expect(Object.keys(sessionPanels(INPUT)).sort()).toEqual(Object.values(PANEL_FILES).flatMap((panelOf) => Object.keys(panelOf(INPUT))).sort());
  });
});
