// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import {
  SPEECH_NOT_ENABLED_DETAIL,
  SPEECH_NOT_ENABLED_TITLE,
  SPEECH_SINGLE_FAILURE_DETAIL,
  SPEECH_SINGLE_FAILURE_TITLE,
} from "./speech-panel";

describe("speech not-enabled vs single-failure copy", () => {
  it("explains the pause without asking people to configure a retired provider", () => {
    expect(SPEECH_NOT_ENABLED_TITLE).toBe("正式配音已暂停。");
    expect(SPEECH_NOT_ENABLED_DETAIL).toContain("已有配音和用量记录会保留");
  });

  it("uses a different sentence for one-off task failures", () => {
    expect(SPEECH_SINGLE_FAILURE_TITLE).toBe("单次生成失败，可以重试");
    expect(SPEECH_SINGLE_FAILURE_DETAIL).toContain("单次任务失败");
    expect(SPEECH_SINGLE_FAILURE_DETAIL).not.toBe(SPEECH_NOT_ENABLED_DETAIL);
    expect(SPEECH_SINGLE_FAILURE_TITLE).not.toContain("正式配音已暂停");
  });
});
