// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WritingQuotaUpdate, WritingQuotaView } from "@ai-drama/contracts";
import { AdminWritingQuota } from "./admin-writing-quota";

const csrf = "c".repeat(43);
const endpoint = "/api/v1/admin/models/writing-quota";
const sample: WritingQuotaView = {
  revision: 3,
  settings: { mode: "fixed", maxCallsPerDay: 30, maxActiveRuns: 1, warningPercent: 80 },
  usage: {
    asOf: "2026-12-25T07:10:00.000Z", used: 27, activeRuns: 0,
    nextReleaseAt: "2026-12-25T12:42:00.000Z", nextReleaseCount: 1,
    readyAt: "2026-12-25T13:14:00.000Z", breakdown: [{ kind: "auto_creation", count: 27 }],
  },
  history: [],
  writer: { provider: "ff-api", model: "gpt-6.2-astra" },
};
function install(read: () => Response = () => Response.json(sample), write?: (input: WritingQuotaUpdate) => Response, role = "operator") {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/v1/auth/session") return Response.json({ enabled: true, authenticated: true, role });
    if (url !== endpoint) throw new Error("Unexpected network request");
    if (init?.method === "GET") return read();
    if (init?.method !== "PUT" || !write) throw new Error("Unexpected write");
    return write(JSON.parse(String(init.body)) as WritingQuotaUpdate);
  });
  vi.stubGlobal("fetch", fetch);
  render(<AdminWritingQuota />);
  return fetch;
}

beforeEach(() => { document.cookie = `ads_csrf=${csrf}; Path=/`; });
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.cookie = "ads_csrf=; Max-Age=0; Path=/";
});

const click = (name: string) => fireEvent.click(screen.getByRole("button", {name}));
const unlimited = () => fireEvent.click(screen.getByRole("radio", {name:"无限次"}));
const ready = () => screen.findByRole("heading", {name:"编剧调用额度"});
const cap = () => screen.getByRole<HTMLInputElement>("textbox", {name:/24 小时调用上限/});
const active = () => screen.getByRole<HTMLInputElement>("textbox", {name:"最大并发任务数"});
const usage = () => within(screen.getByRole("region", {name:"当前用量"}));
const preview = () => screen.getByRole("region", {name:"创作台提示预览"}).textContent;

it("uses saved rolling counts and separates the first release from a single episode's retry time", async () => {
  const fetch = install();
  await ready();
  expect(screen.getByRole("link", {current: "page"}).textContent).toBe("调用额度");
  expect(usage().getByText("90%")).toBeTruthy();
  expect(usage().getByText("12-25 20:42")).toBeTruthy();
  expect(preview()).toContain("还差 3 次");
  expect(preview()).toContain("12-25 21:14");
  expect(preview()).toContain("任务预算以提交时设置为准");
  expect(preview()).toContain("FF API · gpt-6.2-astra");
  // 27 calls already used. A topic retry is reserved once, then three more calls per round.
  for (const [value, hint] of [
    ["5", "请提高上限"], ["33", "选题重试可能导致初审暂停"], ["34", "修订复审可能中断"],
    ["36", "修订复审可能中断"], ["37", "最多 1 轮修订复审"], ["39", "最多 1 轮修订复审"],
    ["40", "最多 2 轮修订复审"], ["42", "最多 2 轮修订复审"], ["43", "最多 3 轮修订复审"],
  ]) {
    fireEvent.change(cap(), {target:{value}});
    expect(preview()).toContain(hint);
    expect(preview()).not.toContain("21:14");
  }
  click("100 次");
  expect(cap().value).toBe("100");
  expect(usage().getByText("90%")).toBeTruthy();
  click("撤销修改");
  expect(cap().value).toBe("30");
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("never treats empty or invalid numbers as unlimited, bounds both steppers and restores inputs", async () => {
  install();
  await ready();
  for (const value of ["","0","-1","30.5","501","1e2"]) {
    fireEvent.change(cap(), {target:{value}});
    expect(screen.getByText(/请输入 1 至 500/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button",{name:"保存设置"}).disabled).toBe(true);
  }
  click("500 次");
  expect(screen.getByRole<HTMLButtonElement>("button",{name:"增加调用上限"}).disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button",{name:"减少并发任务"}).disabled).toBe(true);
  fireEvent.change(active(), {target:{value:"11"}});
  unlimited();
  expect(screen.getByText(/请输入 1 至 10/)).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>("button",{name:"保存并启用无限次"}).disabled).toBe(true);
  fireEvent.click(screen.getByRole("radio", {name:"自定义上限"}));
  expect(cap().value).toBe("500");
});

it("saves unlimited only on explicit click with revision and CSRF, retains fixed values and shows history", async () => {
  const fetch = install(undefined, ({ expectedRevision, ...settings }) => Response.json({
    ...sample, settings, revision:expectedRevision + 1,
    history:[{revision:expectedRevision+1, actor:"测试管理员", at:sample.usage.asOf, before:sample.settings,after:settings}],
  }));
  await ready();
  click("增加并发任务");
  unlimited();
  expect(screen.getByText("模型调用仍会产生费用。")).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(preview()).toContain("工作区不限次数");
  expect(usage().getByText("额度不足")).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(2);
  click("保存并启用无限次");
  expect(await screen.findByText("额度设置已保存")).toBeTruthy();
  const writes = fetch.mock.calls.filter(([,init])=>init?.method === "PUT");
  expect(writes).toHaveLength(1);
  const [url,init] = writes[0]!;
  expect(url).toBe(endpoint);
  expect(new Headers(init?.headers).get("x-csrf-token")).toBe(csrf);
  expect(JSON.parse(String(init?.body))).toEqual({...sample.settings, mode:"unlimited", maxActiveRuns:2, expectedRevision:3});
  expect(usage().getByText("∞")).toBeTruthy();
  expect(usage().getByText("27")).toBeTruthy();
  fireEvent.click(screen.getByRole("radio",{name:"自定义上限"}));
  expect(cap().value).toBe("30");
  expect(screen.getByRole<HTMLSelectElement>("combobox").value).toBe("80");
  click("修改记录");
  expect(screen.getByRole("dialog",{name:"额度修改记录"}).textContent).toContain("测试管理员");
  click("关闭");
  click("用量明细");
  expect(screen.getByRole("dialog",{name:"编剧用量明细"}).textContent).toContain("自动创作");
});

it("warns at the saved threshold, keeps concurrency effective and allows alerts to be disabled",async () => {
  const base = {...sample,usage:{...sample.usage,used:24,activeRuns:1,breakdown:[{kind:"auto_creation",count:24}]}};
  install(()=>Response.json(base),({expectedRevision,...settings})=>Response.json({...base,revision:expectedRevision+1,settings}));
  await ready();
  expect(usage().getByText("用量预警")).toBeTruthy();
  unlimited();
  expect(preview()).toContain("并发任务已满");
  click("撤销修改");
  fireEvent.change(screen.getByRole("combobox"),{target:{value:"95"}});
  click("保存设置");
  expect(await screen.findByText("额度充足")).toBeTruthy();
  fireEvent.click(screen.getByRole("switch"));
  click("保存设置");
  expect(await screen.findByText("额度设置已保存")).toBeTruthy();
  expect(screen.getByRole<HTMLSelectElement>("combobox").disabled).toBe(true);
});

it("keeps unsaved values after stale revision and requires explicit reload before another attempt",async () => {
  let latest = sample;
  const fetch = install(()=>Response.json(latest),()=>{
    latest = {...sample,revision:4,settings:{...sample.settings,maxCallsPerDay:300}};
    return Response.json({error:{message:"secret"}},{status:409});
  });
  await ready();
  click("100 次");
  click("保存设置");
  expect((await screen.findByRole("alert")).textContent).toContain("其他管理员");
  expect(document.body.textContent).not.toContain("secret");
  expect(cap().value).toBe("100");
  click("放弃修改并重新读取");
  expect(await screen.findByDisplayValue("300")).toBeTruthy();
  expect(fetch.mock.calls.filter(([,init])=>init?.method === "PUT")).toHaveLength(1);
});

it("denies creators before loading quota and rejects malformed successful responses",async()=>{
  const fetch = install(undefined,undefined,"creator");
  expect(await screen.findByText("没有配置权限")).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(1);
  cleanup();
  install(()=>Response.json({...sample,settings:{...sample.settings,maxCallsPerDay:0}}));
  expect(await screen.findByText("配置读取失败")).toBeTruthy();
  expect(screen.queryByRole("radio")).toBeNull();
});

it("requires operator model privileges and keeps credentials out of read errors", async () => {
  install(() => Response.json({error:{message:"secret"}}, {status:403}));
  expect(await screen.findByText("没有配置权限")).toBeTruthy();
  expect(document.body.textContent).not.toContain("secret");
  expect(screen.queryByRole("radio")).toBeNull();
});

it("shows empty activity and unconfigured writer without promising creation", async () => {
  install(() => Response.json({
    ...sample,writer:null,usage:{...sample.usage,used:0,readyAt:null,nextReleaseAt:null,nextReleaseCount:0,breakdown:[]},
  }));
  await ready();
  unlimited();
  expect(preview()).toContain("暂未配置编剧");
  expect(usage().getByText("暂无调用，全部额度可用。")).toBeTruthy();
  click("用量明细");
  expect(screen.getByRole("dialog").textContent).toContain("暂无调用记录");
  click("关闭");
  click("修改记录");
  expect(screen.getByRole("dialog").textContent).toContain("暂无修改记录");
});

it("does not show a success after an unreadable PUT receipt, or resend it on reload",async()=>{
  const fetch = install(undefined, () => Response.json({success:true,unexpected:"secret"}));
  await ready();
  unlimited();
  click("保存并启用无限次");
  expect((await screen.findByRole("alert")).textContent).toContain("未能确认保存结果");
  expect(document.body.textContent).not.toContain("secret");
  expect(usage().getByText("额度不足")).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>("button",{name:"保存并启用无限次"}).disabled).toBe(true);
  click("放弃修改并重新读取");
  expect(await screen.findByDisplayValue("30")).toBeTruthy();
  expect(fetch.mock.calls.filter(([,init])=>init?.method === "PUT")).toHaveLength(1);
});
