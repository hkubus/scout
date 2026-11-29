// What classifyListing sends Jev for a subcategory, for the pinned-prompt test (prompts.test.ts).
import { join } from "node:path";
import type { Subcat } from "../../server/pcparts";
import { attrQuestions, buildStateText, commonQuestions, productQuestion, type ClassifyListing } from "../../server/pcparts/classify";
import type { Question } from "../../server/pcparts/jev";

/** The pinned prompts. Regenerate only for an intended prompt change: delete it and run `bun test/prompts.ts`. */
export const PINNED_PATH = join(new URL(".", import.meta.url).pathname, "fixtures", "jev-prompts.json");

/** A listing with nothing in it but the subcategory: the first line of the state names it. */
const EMPTY_LISTING = { params: "[]", priceValue: 100, priceCurrency: "PLN", negotiable: false, priceType: "price", business: false, title: "t", description: "" } as unknown as ClassifyListing;

/** What classifyListing sends for a subcategory (catalog candidates fixed, they come from the catalog). */
export function promptOf(sc: Subcat): { state: string; questions: Record<string, Question> } {
  const questions: Record<string, Question> = { ...commonQuestions(sc), ...attrQuestions(sc) };
  if (sc.mode.kind === "catalog") questions.product = productQuestion(sc.mode.catalog, [{ id: "model-a", name: "Model A" }]);
  return { state: buildStateText(EMPTY_LISTING, sc).split("\n")[0]!, questions };
}

if (import.meta.main) {
  const { existsSync, writeFileSync } = await import("node:fs");
  const { SUBCATS } = await import("../../server/pcparts");
  if (existsSync(PINNED_PATH)) throw new Error(`${PINNED_PATH} exists: delete it first to re-pin on purpose`);
  const pinned = Object.fromEntries(SUBCATS.filter((s) => s.mode.kind !== "olx").map((s) => [s.slug, promptOf(s)]));
  writeFileSync(PINNED_PATH, JSON.stringify(pinned, null, 2) + "\n");
  console.log(`pinned ${Object.keys(pinned).length} subcategories to ${PINNED_PATH}`);
}
