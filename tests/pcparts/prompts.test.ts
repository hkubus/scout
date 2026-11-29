// The text Jev reads for every classified subcategory, pinned byte for byte. The attribute options
// in core/src/subcats.ts serve two readers: Jev (the guidance in them steers its answers, and
// changing a word changes past and future classifications) and people (the display labels). This
// test keeps the first fixed while the labels change. If a prompt change is intended, regenerate
// the fixture on purpose (see prompts.ts) and say why in the commit.
import "./support/env";
import { describe, test } from "node:test";
import { expect } from "./support/expect";
import { readFileSync } from "node:fs";
import { SUBCATS } from "../../server/pcparts";
import { PINNED_PATH, promptOf } from "./prompts";

const JEV_SUBCATS = SUBCATS.filter((s) => s.mode.kind !== "olx");

describe("the text sent to Jev", () => {
  const pinned = JSON.parse(readFileSync(PINNED_PATH, "utf8")) as Record<string, unknown>;

  test("covers every Jev-classified subcategory", () => {
    expect(Object.keys(pinned).sort()).toEqual(JEV_SUBCATS.map((s) => s.slug).sort());
  });

  for (const sc of JEV_SUBCATS) {
    test(`${sc.slug}: byte-identical to the pinned prompt`, () => {
      expect(JSON.stringify(promptOf(sc))).toBe(JSON.stringify(pinned[sc.slug]));
    });
  }
});
