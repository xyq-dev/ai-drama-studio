import type { CastingService } from "./casting.service";
import type { FrameBoardService } from "./frame-board.service";

type Usage = "video" | "commercial";
export type CheckPortraitUsage = (projectId: string, ownerId: string | null, usage: Usage) => Promise<void>;

/**
 * A changed casting assignment cannot confer rights on an earlier image.
 * Legacy film runs may have no owner in their snapshot. In that case the caller
 * must still check live assignments and the board must resolve the project owner.
 */
export function portraitAccess(
  casting: Pick<CastingService, "assertUnbound" | "assertProjectUsage">,
  frames: Pick<FrameBoardService, "assertProjectUsage">,
) {
  const check: CheckPortraitUsage = async (project, owner, usage) => {
    await casting.assertProjectUsage(project, owner, usage);
    await frames.assertProjectUsage(project, owner, usage);
  };
  return {
    check,
    // Independent film runs currently re-plan characters. Never infer identity
    // from display names or shot numbers, or quietly drop a selected portrait.
    async checkAutomatic(project: string, owner: string | null) {
      await check(project, owner, "video");
      await casting.assertUnbound(project, owner);
    },
  };
}
