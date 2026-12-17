// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  BAILIAN_CAPABILITIES, BAILIAN_TTS_MODEL, DEFAULT_DUBBING_STRATEGIES, DUBBING_SAMPLE_TEXT,
  KOKORO_CAPABILITIES, KOKORO_MODEL, dubbingVoiceEditSchema,
} from "@ai-drama/contracts";
import { DubbingDirectorAdmin } from "./dubbing-director-admin";

vi.mock("./admin-access", () => ({ AdminFrame: ({ children }: { children: React.ReactNode }) => children }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each([
  { provider: "kokoro", model: KOKORO_MODEL, capabilities: KOKORO_CAPABILITIES, voiceId: "kokoro:zf_005", name: "清亮女声" },
  { provider: "bailian", model: BAILIAN_TTS_MODEL, capabilities: BAILIAN_CAPABILITIES, voiceId: "longanlingxin_v3.1", name: "龙安灵心" },
])("edits an adminView $provider voice without echoing read-only fields and reloads it", async option => {
  const fields = { voiceId: option.voiceId, name: option.name, gender: "female", ageFeeling: "青年",
    traits: ["清亮"], roles: ["女主角"], description: "青年，清亮", enabled: true };
  const row = { ...option, ...fields, verified: true, verifiedLabel: "已验证音色" };
  const admin = {
    revision: 12, defaultEngine: option.provider, savedEngine: option.provider, engines: [],
    strategies: DEFAULT_DUBBING_STRATEGIES, sampleText: DUBBING_SAMPLE_TEXT, videoUnderstanding: false,
    cost: { confirmBeforePaid: true, showBatchPreview: true, unavailable: "pause", perTaskLimit: 20 },
    textModel: { provider: null, model: null, priced: false, configured: false }, voices: [row],
  };
  const writes: unknown[] = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/v1/admin/dubbing-director" && init?.method === "GET") return Response.json(admin);
    if (url !== "/api/v1/admin/dubbing-director/voices" || init?.method !== "PUT") return Response.json({}, { status: 404 });
    const body = JSON.parse(String(init.body));
    writes.push(body);
    const { revision, ...edit } = body;
    const parsed = dubbingVoiceEditSchema.safeParse(edit);
    if (!parsed.success || revision !== admin.revision) return Response.json({}, { status: 400 });
    Object.assign(row, parsed.data);
    admin.revision++;
    return Response.json({ revision: admin.revision });
  });
  vi.stubGlobal("fetch", fetch);
  render(<DubbingDirectorAdmin />);
  fireEvent.click(await screen.findByRole("tab", { name: "音色库" }));
  fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
  fireEvent.change(screen.getByLabelText("显示名称"), { target: { value: "  灯塔旁白  " } });
  fireEvent.change(screen.getByLabelText("适合角色"), { target: { value: "女主角、旁白" } });
  fireEvent.click(screen.getByRole("switch", { name: "启用音色" }));
  fireEvent.click(screen.getByRole("button", { name: "保存音色" }));
  await screen.findByText("灯塔旁白");
  expect(writes).toEqual([{ ...fields, revision: 12, name: "灯塔旁白", roles: ["女主角", "旁白"], enabled: false }]);
  expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "PUT", "GET"]);
  expect(screen.getByText(/已停用 · 已验证/)).toBeTruthy();
  expect(screen.getByText(new RegExp(option.voiceId))).toBeTruthy();
});
