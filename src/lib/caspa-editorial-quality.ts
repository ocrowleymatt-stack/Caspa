/**
 * Conservative editorial checks for CASPA.
 * Signals are suggestions, not automated manuscript rewrites.
 * This module is deliberately dependency-free for safe staging integration.
 */
export type EditorialFlag = {
  kind: "repeated-sentence" | "repeated-opening" | "stock-phrase";
  start: number;
  end: number;
  excerpt: string;
  explanation: string;
};
const STOCK = /\b(?:little did (?:he|she|they) know|for what felt like an eternity|a shiver ran down (?:his|her|their) spine)\b/gi;
export function normaliseSentence(text: string, ignoreNumbers: boolean): string {
  const sentence = ignoreNumbers ? text.replace(/\p{N}+/gu, '0') : text;
  return sentence.toLocaleLowerCase('en-GB').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function scanProse(text: string, options: { ignoreNumbers?: boolean } = {}): EditorialFlag[] {
  const result: EditorialFlag[] = [];
  const seen = new Map<string, number>();
  const openings = new Map<string, number>();
  const sentences = /[^.!?\n]+[.!?]+|[^.!?\n]+$/gm;
  for (const m of text.matchAll(sentences)) {
    const raw = m[0], sentence = raw.trim();
    if (!sentence) continue;
    const start = (m.index ?? 0) + raw.indexOf(sentence);
    const normalized = normaliseSentence(sentence, options.ignoreNumbers === true);
    if (normalized.length >= 35 && seen.has(normalized)) {
      result.push({kind:"repeated-sentence",start,end:start+sentence.length,excerpt:sentence,explanation:"Sentence repeats an earlier sentence; review in context."});
    }
    seen.set(normalized,start);
    const opening = normalized.split(" ").slice(0,4).join(" ");
    if (opening.split(" ").length === 4) {
      const count = (openings.get(opening) ?? 0) + 1;
      openings.set(opening,count);
      if (count >= 3) result.push({kind:"repeated-opening",start,end:start+sentence.length,excerpt:sentence,explanation:"Four-word sentence opening occurs at least three times."});
    }
  }
  for (const m of text.matchAll(STOCK)) result.push({kind:"stock-phrase",start:m.index!,end:m.index!+m[0].length,excerpt:m[0],explanation:"Potential stock phrase; intentional use may be appropriate."});
  return result.sort((a,b)=>a.start-b.start);
}
