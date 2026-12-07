// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FilmStagePanel } from "./film-stage-panel";
import { filmFixtureArtifact, filmFixtureRun } from "./film-production.test-fixtures";

afterEach(() => { cleanup(); sessionStorage.clear(); });
const callbacks = () => ({ onSelect: vi.fn(), onEdit: vi.fn(async () => true), onAccept: vi.fn(async () => true), onRework: vi.fn(async () => true) });

it("keeps a body-only screenplay read-only instead of saving display text without production scenes", () => {
  const run = filmFixtureRun(), actions = callbacks();
  run.artifacts = [filmFixtureArtifact("screenplay", 15, "旧版正文，尚未提供场次结构。")];
  render(<FilmStagePanel run={run} selected="screenplay" busy={false} {...actions} />);
  expect(screen.getByText("此版本缺少可编辑的完整场次结构，暂不能直接修改正文。")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "编辑正文" })).toBeNull();
  expect(actions.onEdit).not.toHaveBeenCalled();
});

it("preserves an author original as a read-only artifact", () => {
  const run = filmFixtureRun(), actions = callbacks(), script = run.artifacts.find(artifact => artifact.kind === "screenplay")!;
  script.source = "author";
  run.input = { ...run.input, entry: "script", authorScript: String(script.content.body) };
  const original = structuredClone(script.content);
  render(<FilmStagePanel run={run} selected="screenplay" busy={false} {...actions} />);
  expect(screen.queryByRole("button", { name: "编辑正文" })).toBeNull();
  expect(screen.getByTestId("film-artifact-body").textContent).toBe(run.input.authorScript);
  expect(script.content).toEqual(original);
  expect(actions.onEdit).not.toHaveBeenCalled();
});

it("allows a generated revision after author-script rework has retired while retaining the original", async () => {
  const run = filmFixtureRun(), actions = callbacks(), script = run.artifacts.find(artifact => artifact.kind === "screenplay")!;
  const raw = "作者原稿\r\n\n逐字保留。  ";
  run.input = { ...run.input, entry: "script", authorScript: raw }; run.rework = null;
  const author = { ...filmFixtureArtifact("screenplay", 90, raw), source: "author" as const, kind: "author_script", key: "author-script" };
  run.artifacts.push(author); script.revisionNo = 2;
  render(<FilmStagePanel run={run} selected="screenplay" busy={false} {...actions} />);
  fireEvent.click(screen.getByRole("button", { name: "编辑正文" }));
  fireEvent.change(screen.getByRole("textbox", { name: "第 1 场可拍动作" }), { target: { value: "林晚合上抽屉。" } });
  fireEvent.click(screen.getByRole("button", { name: "保存新候选" }));
  await waitFor(() => expect(actions.onEdit).toHaveBeenCalledTimes(1));
  expect(author.content.body).toBe(raw); expect(run.input.authorScript).toBe(raw);
});

it("retains a legacy prose draft for reference but requires an actual scene edit before saving", async () => {
  const run = filmFixtureRun(), actions = callbacks(), script = run.artifacts.find(artifact => artifact.kind === "screenplay")!;
  const key = `ads-workbench-draft:film:artifact:${run.id}:${script.id}`;
  sessionStorage.setItem(key, JSON.stringify({ baselineHash: script.contentHash, text: "尚未同步的旧正文草稿" }));
  render(<FilmStagePanel run={run} selected="screenplay" busy={false} {...actions} />);
  expect(screen.getByText("尚未同步的旧正文草稿")).toBeTruthy();
  expect(screen.getByRole("button", { name: "保存新候选" }).hasAttribute("disabled")).toBe(true);
  fireEvent.change(screen.getByRole("textbox", { name: "第 1 场可拍动作" }), { target: { value: "林晚将信藏进口袋。" } });
  fireEvent.click(screen.getByRole("button", { name: "保存新候选" }));
  await waitFor(() => expect(actions.onEdit).toHaveBeenCalledTimes(1));
  const content = actions.onEdit.mock.calls[0] as unknown as [unknown, { body: string; scenes: Array<{ action: string }> }];
  expect(content[1].body).toContain("林晚将信藏进口袋。");
  expect(content[1].body).not.toContain("尚未同步的旧正文草稿");
  expect(content[1].scenes[0]?.action).toBe("林晚将信藏进口袋。");
  expect(actions.onRework).not.toHaveBeenCalled();
});

it("restores unsaved scene edits and blocks empty production dialogue", () => {
  const run = filmFixtureRun(), actions = callbacks();
  const first = render(<FilmStagePanel run={run} selected="screenplay" busy={false} {...actions} />);
  fireEvent.click(screen.getByRole("button", { name: "编辑正文" }));
  fireEvent.change(screen.getByRole("textbox", { name: "第 1 场对白 1" }), { target: { value: "你终于来了。" } });
  first.unmount();
  render(<FilmStagePanel run={run} selected="screenplay" busy={false} {...actions} />);
  expect((screen.getByRole("textbox", { name: "第 1 场对白 1" }) as HTMLTextAreaElement).value).toBe("你终于来了。");
  fireEvent.change(screen.getByRole("textbox", { name: "第 1 场对白 1" }), { target: { value: "" } });
  expect(screen.getByRole("alert").textContent).toContain("每句对白须为");
  expect(screen.getByRole("button", { name: "保存新候选" }).hasAttribute("disabled")).toBe(true);
  expect(actions.onEdit).not.toHaveBeenCalled();
});
