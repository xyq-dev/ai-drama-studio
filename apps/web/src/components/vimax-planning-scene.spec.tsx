// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VimaxCandidateTargets } from "@ai-drama/contracts";
import { StudioClient } from "../lib/studio-client";
import { vimaxPlanningFixture } from "../lib/vimax-planning-test-fixtures";
import { VimaxPlanningSetup } from "./vimax-planning-setup";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function setup() {
  const f = vimaxPlanningFixture();
  const empty: VimaxCandidateTargets = { ...f.targets, targets: [] };
  const targets = vi.fn(async () => empty);
  const episodes = vi.spyOn(StudioClient.prototype, "get").mockResolvedValue({ items: [{
    id: f.source.episodeId, rowVersion: 12, approvedScriptRevisionId: f.source.scriptRevisionId,
    currentScriptRevisionId: f.source.scriptRevisionId, currentScriptReviewStatus: "APPROVED", currentScriptFreshnessStatus: "CURRENT",
  }] });
  const write = vi.spyOn(StudioClient.prototype, "write");
  const start = vi.fn();
  const props = { source: f.source, onCandidate: vi.fn(), targetsClient: { targets },
    planningClient: { start, options: vi.fn(), list: vi.fn(), get: vi.fn(), cancel: vi.fn() } };
  return { ...f, empty, targets, episodes, write, start, props };
}

async function selectMissing() {
  fireEvent.click(screen.getByRole("button", { name: "准备在线单场景规划" }));
  const missing = await screen.findByRole("option", { name: /1\..*待建立/ });
  fireEvent.change(screen.getByLabelText("选择空场景及原文范围"), { target: { value: (missing as HTMLOptionElement).value } });
  return screen.getByRole("button", { name: "从剧本建立场景" });
}

describe("building a director planning target from the approved script", () => {
  it("uses the exact source heading, pinned revision, optimistic lock and idempotent write, then reads and selects the saved scene", async () => {
    const h = setup();
    const saved = { ...h.empty, targets: [{ ...h.target, eligible: true, reasons: [], activeShotCount: 0 }] };
    h.write.mockImplementation(async () => {
      h.targets.mockResolvedValue(saved);
      return { status: 201, body: { entityId: h.target.sceneId } };
    });
    render(<VimaxPlanningSetup {...h.props} />);
    const create = await selectMissing();
    expect(h.episodes).not.toHaveBeenCalled();
    expect(h.write).not.toHaveBeenCalled();
    fireEvent.click(create); fireEvent.click(create);
    await waitFor(() => expect((screen.getByLabelText("选择空场景及原文范围") as HTMLSelectElement).value).toBe(h.target.sceneId));
    expect(h.write).toHaveBeenCalledTimes(1);
    expect(h.write).toHaveBeenCalledWith({
      path: `/projects/${h.source.projectId}/episodes/${h.source.episodeId}/scenes`,
      body: { sourceScriptRevisionId: h.source.scriptRevisionId, heading: h.target.heading, ordinal: 1, summary: "", timeOfDay: null },
      ifMatch: 12, idempotencyKey: `storyboard-scene-${h.source.scriptRevisionId}-1-12`,
    });
    expect((screen.getByLabelText("我已核对选中原文范围、每句对白与具体角色身份") as HTMLInputElement).checked).toBe(false);
    expect(h.start).not.toHaveBeenCalled();
  });

  it("reuses a scene another tab filled and opens its existing shots without creating or sending another request", async () => {
    const h = setup();
    h.targets.mockResolvedValueOnce(h.empty).mockResolvedValue({
      ...h.empty, targets: [{ ...h.target, eligible: false, reasons: ["target_has_shots"], activeShotCount: 2 }],
    });
    render(<VimaxPlanningSetup {...h.props} />);
    fireEvent.click(await selectMissing());
    expect((await screen.findByRole("link", { name: "查看已有分镜" })).getAttribute("href")).toBe(
      `/projects/${h.source.projectId}?focus=scene&episode=${h.source.episodeNo}&scene=${h.target.sceneId}`,
    );
    expect(h.write).not.toHaveBeenCalled(); expect(h.start).not.toHaveBeenCalled();
  });

  it("requires a refreshed target read when the first save response is lost, without a second write", async () => {
    const h = setup();
    h.write.mockImplementation(async () => {
      h.targets.mockResolvedValue({ ...h.empty, targets: [{ ...h.target, eligible: true, reasons: [], activeShotCount: 0 }] });
      throw new TypeError("fetch failed");
    });
    render(<VimaxPlanningSetup {...h.props} />);
    fireEvent.click(await selectMissing());
    expect((await screen.findByRole("alert")).textContent).toContain("暂未确认");
    expect(screen.queryByRole("button", { name: "从剧本建立场景" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "刷新可规划场景" }));
    expect((await screen.findByRole("option", { name: /1\..*内景/ }) as HTMLOptionElement).value).toBe(h.target.sceneId);
    expect(h.write).toHaveBeenCalledTimes(1);
    expect(h.start).not.toHaveBeenCalled();
  });

  it("does not replace an occupied ordinal when the existing heading differs", async () => {
    const h = setup();
    h.targets.mockResolvedValueOnce(h.empty).mockResolvedValue({
      ...h.empty, targets: [{ ...h.target, heading: "另一场戏", eligible: true, reasons: [], activeShotCount: 0 }],
    });
    render(<VimaxPlanningSetup {...h.props} />);
    fireEvent.click(await selectMissing());
    expect((await screen.findByRole("alert")).textContent).toContain("核对同序号的场景");
    expect(h.write).not.toHaveBeenCalled();
    expect(h.start).not.toHaveBeenCalled();
  });

  it("preserves an unavailable source and asks for a new read when approval changed before the click", async () => {
    const h = setup(); h.episodes.mockResolvedValue({ items: [] });
    render(<VimaxPlanningSetup {...h.props} />);
    fireEvent.click(await selectMissing());
    expect((await screen.findByRole("alert")).textContent).toContain("剧本版本已变化");
    expect(h.write).not.toHaveBeenCalled();
  });
});
