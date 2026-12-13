import { AUTO_CREATION_EPISODE_SCHEMA, autoEpisodeSchema } from "@ai-drama/contracts";

const assetNeedsSchema = autoEpisodeSchema(1).shape.scenes.element.shape.assetNeeds;
const MAX_ITEMS = 4;
const MAX_INPUT_ITEMS = 2 * MAX_ITEMS;

export interface AutoAssetNeedsRepair {
  sceneNo: number;
  deduplicated: number;
  merged: number;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Only consider a bounded overflow of otherwise legal asset descriptions. Pack adjacent items
 * using the same separator as the script renderer. Never truncate an item or reorder the list.
 * This is atomic across scenes. The caller must still validate the complete episode or revision.
 */
export function repairAutoEpisodeAssetNeeds(input: unknown): { value: unknown; repairs: AutoAssetNeedsRepair[] } {
  const unchanged = { value: input, repairs: [] };
  if (!record(input) || input.schema !== AUTO_CREATION_EPISODE_SCHEMA ||
      !Array.isArray(input.scenes) || input.scenes.length > 10) return unchanged;

  const scenes: unknown[] = [...input.scenes];
  const repairs: AutoAssetNeedsRepair[] = [];
  for (const [index, scene] of scenes.entries()) {
    if (!record(scene) || scene.sceneNo !== index + 1 || !Array.isArray(scene.assetNeeds)) return unchanged;
    const needs: unknown[] = scene.assetNeeds;
    if (needs.length > MAX_INPUT_ITEMS) return unchanged;
    if (needs.length <= MAX_ITEMS) {
      if (!assetNeedsSchema.safeParse(needs).success) return unchanged;
      continue;
    }
    const unique = new Set<string>();
    for (const item of needs) {
      const parsed = assetNeedsSchema.element.safeParse(item);
      if (!parsed.success) return unchanged;
      unique.add(parsed.data);
    }

    const packed: string[] = [];
    let remaining = unique.size;
    for (const item of unique) {
      const previous = packed.at(-1);
      const combined = previous && `${previous}、${item}`;
      if (packed.length + remaining > MAX_ITEMS && combined && assetNeedsSchema.element.safeParse(combined).success) {
        packed[packed.length - 1] = combined;
      } else {
        packed.push(item);
      }
      remaining -= 1;
    }
    if (!assetNeedsSchema.safeParse(packed).success) return unchanged;
    scenes[index] = { ...scene, assetNeeds: packed };
    repairs.push({ sceneNo: index + 1, deduplicated: needs.length - unique.size, merged: unique.size - packed.length });
  }
  return repairs.length ? { value: { ...input, scenes }, repairs } : unchanged;
}
