/** Beijing public list price. This is a preview, not an account charge or a paid quota. */
export const BAILIAN_TTS_MODEL = "qwen-audio-3.1-tts-plus";
export const BAILIAN_SAMPLE_TEXT = "风停了，你听，远处传来了海浪的声音。";
export const BAILIAN_PRICE_FEN_PER_TEN_THOUSAND = 140;

export function bailianBillableCharacters(text: string): number {
  let characters = 0;
  for (const ch of text.trim()) characters += /\p{Script=Han}/u.test(ch) ? 2 : 1;
  return characters;
}

export function bailianPriceLabel(characters: number): string {
  const fen = characters * BAILIAN_PRICE_FEN_PER_TEN_THOUSAND / 10_000;
  if (fen > 0 && fen < 1) return "<¥0.01";
  return "¥" + (Math.round(fen) / 100).toFixed(2);
}

/** Public admin projection. Never include credentials, fingerprints, or provider payloads. */
export interface BailianTtsAdminView {
  revision: number;
  workspaceId: string;
  keyConfigured: boolean;
  enabled: boolean;
  recommendationEnabled: boolean;
  generationEnabled: boolean;
  maxCallsPerDay: number;
  verification: "untested" | "passed" | "failed" | "unknown";
  verifiedAt: string | null;
  source: "none" | "environment" | "console";
  productionAllowed: boolean;
}
