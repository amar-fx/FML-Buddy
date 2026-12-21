/**
 * FML Buddy - Central Converter Pipeline
 */

import { manglishToUnicode } from "./manglishToUnicode";
import { unicodeToFml } from "./unicodeToFml";
import { unicodeToMl } from "./unicodeToMl";
import { unicodeToRoman } from "./unicodeToRoman";

export type InputMode = "unicode" | "manglish";
export type TargetEncoding = "fml" | "ml" | "roman";

export interface ConversionResult {
  unicodeText: string;
  outputText: string;
}

const PIPELINE_CACHE_LIMIT = 500;
const pipelineCache = new Map<string, ConversionResult>();

/**
 * Executes full pipeline from Input -> [Unicode] -> Target Encoding.
 */
export function processConversion(
  input: string,
  mode: InputMode,
  target: TargetEncoding
): ConversionResult {
  if (!input) {
    return { unicodeText: "", outputText: "" };
  }

  const cacheKey = `${mode}:${target}:${input}`;
  const cached = pipelineCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  // Pasted Unicode Malayalam must not be sent through the Manglish parser,
  // even when the user's last selected mode was Manglish.
  const containsMalayalam = /[\u0D00-\u0D7F]/.test(input);

  // Step 1: Resolve Unicode
  const unicodeText = mode === "manglish" && !containsMalayalam
    ? manglishToUnicode(input)
    : input;

  // Step 2: Convert Unicode to Target Encoding
  let outputText = "";
  switch (target) {
    case "fml":
      outputText = unicodeToFml(unicodeText);
      break;
    case "ml":
      outputText = unicodeToMl(unicodeText);
      break;
    case "roman":
      outputText = unicodeToRoman(unicodeText);
      break;
    default:
      outputText = unicodeToFml(unicodeText);
      break;
  }

  const result: ConversionResult = { unicodeText, outputText };

  if (pipelineCache.size >= PIPELINE_CACHE_LIMIT) {
    const iter = pipelineCache.keys();
    for (let k = 0; k < 50; k++) {
      const next = iter.next();
      if (next.done) break;
      pipelineCache.delete(next.value);
    }
  }
  pipelineCache.set(cacheKey, result);

  return result;
}

export { manglishToUnicode, unicodeToFml, unicodeToMl, unicodeToRoman };
