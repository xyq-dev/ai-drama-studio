import { AUTO_CREATION_SOUND_MAX_CHARS, AUTO_REVISION_MAX_EDITS, autoRevisionPatchSchema,
  type AutoEpisode, type AutoRevisionPatch } from "@ai-drama/contracts";
import { mergeAutoRevision } from "./auto-creation-patch";

const secondsTarget = /^scene\.([1-9]|10)\.shot\.([1-6])\.seconds$/u;
const soundTarget = /^scene\.(?:[1-9]|10)\.sound$/u;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Only compact directions. A quote, a sound repeated for effect, or the end of an instruction is never disposable. */
function compactSound(original: string): string {
  const parts = original.split(/(“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|"[^"]*"|'[^']*')/u);
  if (parts.some((s, i) => i % 2 === 0 && /[“”‘’「」『』"']/u.test(s))) return original;
  const compact = parts.map((s, i) => {
    if (i % 2) return s;
    const lines = s.replace(/[ \t\r\n\u3000]+/gu, " ").replace(/ +(?=[，。！？；：])|(?<=[，。！？；：]) +/gu, "")
      .split(/(?<=。)/u);
    // Deduplicate only identical, static recording instructions. Two knocks can be two distinct events.
    return lines.filter((line, index) => line !== lines[index - 1]
      || !/^(?:无配乐|不加配乐|不要加配乐|只保留室内底噪|只留室内底噪|保持现场原声|保留现场原声)。$/u.test(line))
      .join("")
      .replace(/原素材(?:中)?的问答/gu, "原素材问答")
      .replace(/从平板(?:电脑)?的?扬声器(?:中)?(?:传出|外放)/gu, "由平板外放")
      .replace(/按下补录(?:按钮|键)?之?后/gu, "按补录后")
      .replace(/只保留室内的?底噪/gu, "只留室内底噪")
      .replace(/清晰地收录/gu, "清晰收录");
  }).join("").trim();
  return compact.length > 0 && compact.length <= AUTO_CREATION_SOUND_MAX_CHARS ? compact : original;
}

/** A one-second transfer is safe only when it has one unambiguous neighbour and preserves the scene total. */
function balance(patch: AutoRevisionPatch, episode: AutoEpisode, targetSeconds: number): boolean {
  if (patch.edits.length >= AUTO_REVISION_MAX_EDITS) return false;
  const timed = patch.edits.filter(edit => secondsTarget.test(edit.target));
  if (timed.length !== 1) return false;
  const prior = episode.scenes.flatMap(scene => scene.shots);
  if (prior.reduce((sum, shot) => sum + shot.seconds, 0) !== targetSeconds) return false;
  const [, sceneNo, shotNo] = secondsTarget.exec(timed[0]!.target)!;
  const scene = episode.scenes[Number(sceneNo) - 1]!;
  const source = scene.shots[Number(shotNo) - 1]!;
  const transfer = source.seconds - Number(timed[0]!.text);
  if (Math.abs(transfer) !== 1) return false;
  const notes = [scene.action, scene.sound, ...patch.edits.map(e => e.text), ...patch.changes.map(c => c.change)];
  // A shot may be locked by the scene notes, even if its description omits the timing.
  if (notes.some(note => /(?:镜头?|时长)[^。！？；\n]{0,24}(?:不变|不动|固定|锁定|不改)|(?:不改|不动|固定|锁定)[^。！？；\n]{0,12}(?:镜头?|时长)/u.test(note))) return false;
  if ([scene.action, scene.sound, ...patch.edits.map(e => e.text)].some(
    text => /(?:镜头?[^。！？；\n]{0,24}(?:秒|\d\s*s\b)|秒[^。！？；\n]{0,10}镜)/iu.test(text))) return false;
  if (/秒|\d\s*s\b|\d[:：]\d/iu.test(source.framing + source.description)) return false;

  const neighbours = scene.shots.filter(shot => {
    if (Math.abs(shot.shotNo - source.shotNo) !== 1 || shot === prior[0] || shot === prior.at(-1)) return false;
    if (patch.edits.some(edit => edit.target.startsWith(`scene.${sceneNo}.shot.${shot.shotNo}.`))) return false;
    const direction = shot.framing + shot.description;
    if (/秒|\d\s*s\b|\d[:：]\d|定格|静默|黑场|停顿|静候|停留|倒计时/iu.test(direction)) return false;
    if (transfer < 0 && /[“”「」『』"‘’']|对白|独白|旁白|口播|台词|问道|说道/u.test(direction)) return false;
    return shot.seconds + transfer >= 3 && shot.seconds + transfer <= 15;
  });
  if (neighbours.length !== 1) return false;
  const neighbour = neighbours[0]!;
  patch.edits.push({ target: `scene.${sceneNo}.shot.${neighbour.shotNo}.seconds`, text: String(neighbour.seconds + transfer) });
  return true;
}

/**
 * V24 only. The caller must still authorize every target, merge and validate the complete candidate.
 * Never discard unknown keys or repair a malformed envelope by selecting just its valid edits.
 */
export function correctRevisionPatch(value: unknown, episode: AutoEpisode, targetSeconds: number):
  { value: unknown; soundEdits: number; timingEdits: number } {
  const untouched = { value, soundEdits: 0, timingEdits: 0 };
  if (!record(value) || !Array.isArray(value.edits) || value.edits.length > AUTO_REVISION_MAX_EDITS) return untouched;
  let timingEdits = 0, soundEdits = 0;
  const edits = value.edits.map((edit: unknown) => {
    if (record(edit) && typeof edit.target === "string" && secondsTarget.test(edit.target)
      && typeof edit.text === "number" && Number.isInteger(edit.text) && edit.text >= 1 && edit.text <= 15) {
      timingEdits++;
      return { ...edit, text: String(edit.text) };
    }
    return edit;
  });
  const parsed = autoRevisionPatchSchema.safeParse({ ...value, edits });
  if (!parsed.success || parsed.data.episodeNo !== episode.episodeNo) return untouched;
  const patch = parsed.data;
  if (new Set(patch.edits.map(e => e.target)).size !== patch.edits.length) return untouched;
  for (const edit of patch.edits) {
    if (secondsTarget.test(edit.target)) {
      const exact = /^\s*([1-9]|1[0-5])\s*(?:秒钟?|s)?\s*$/iu.exec(edit.text);
      if (!exact) return untouched;
      if (exact[1] !== edit.text) {
        edit.text = exact[1]!;
        timingEdits++;
      }
    } else if (soundTarget.test(edit.target) && edit.text.length > AUTO_CREATION_SOUND_MAX_CHARS) {
      const sound = compactSound(edit.text);
      if (sound === edit.text) return untouched;
      edit.text = sound;
      soundEdits++;
    }
  }
  if (!soundEdits && !patch.edits.some(edit => secondsTarget.test(edit.target))) return untouched;
  // Simulate only the existing episode's allowlisted fields. The caller owns the story/outline/bible permissions.
  const local = patch.edits.filter(edit => !/^(?:story|outline|bible)\./u.test(edit.target));
  if (!mergeAutoRevision({ episode }, { ...patch, edits: local }, 0)) return untouched;
  if (balance(patch, episode, targetSeconds)) timingEdits++;
  return timingEdits || soundEdits ? { value: patch, timingEdits, soundEdits } : untouched;
}
