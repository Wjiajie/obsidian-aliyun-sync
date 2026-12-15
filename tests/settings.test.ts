import { describe, expect, it } from "vitest";
import { normalizeSettings } from "../src/settings";
import type { AliyunSyncSettings } from "../src/types";

describe("settings normalization", () => {
  it("uses quiet manual sync defaults", () => {
    const settings = normalizeSettings({});
    expect(settings.includeObsidianConfig).toBe(false);
    expect(settings.showSyncCompletionNotice).toBe(false);
    expect(settings.localManifestDebounceSeconds).toBe(1);
  });

  it("drops obsolete auto-sync settings from legacy saved data", () => {
    const legacy = {
      autoSyncOnStartup: true,
      startupSyncDelaySeconds: 30,
      autoSyncIntervalMinutes: 5,
      autoSyncOnSave: false,
      syncOnSaveDebounceSeconds: 2
    } as unknown as Partial<AliyunSyncSettings>;
    const settings = normalizeSettings(legacy) as unknown as Record<string, unknown>;

    expect(settings).not.toHaveProperty("autoSyncOnStartup");
    expect(settings).not.toHaveProperty("startupSyncDelaySeconds");
    expect(settings).not.toHaveProperty("autoSyncIntervalMinutes");
    expect(settings).not.toHaveProperty("autoSyncOnSave");
    expect(settings).not.toHaveProperty("syncOnSaveDebounceSeconds");
  });

  it("keeps parallel transfer count in a conservative range", () => {
    expect(normalizeSettings({ maxParallelTransfers: 4 }).maxParallelTransfers).toBe(4);
    expect(normalizeSettings({ maxParallelTransfers: 0 }).maxParallelTransfers).toBe(3);
    expect(normalizeSettings({ maxParallelTransfers: 99 }).maxParallelTransfers).toBe(6);
  });

  it("defaults and clamps bulk download protection thresholds", () => {
    expect(normalizeSettings({}).maxDownloadCount).toBe(100);
    expect(normalizeSettings({ maxDownloadCount: 0 }).maxDownloadCount).toBe(100);
    expect(normalizeSettings({ maxDownloadPercentage: 150 }).maxDownloadPercentage).toBe(100);
    expect(normalizeSettings({ maxDownloadPercentage: -1 }).maxDownloadPercentage).toBe(1);
  });

  it("keeps sync completion notices off by default", () => {
    expect(normalizeSettings({}).showSyncCompletionNotice).toBe(false);
    expect(normalizeSettings({ showSyncCompletionNotice: true }).showSyncCompletionNotice).toBe(true);
  });

  it("defaults to ignoring generated conflict copies", () => {
    const settings = normalizeSettings(null);
    expect(settings.ignorePatterns).toContain("*.conflict.*");
    expect(settings.initialSyncConflictStrategy).toBe("prefer-newer");
  });

  it("adds new default ignore patterns when loading old saved settings", () => {
    const settings = normalizeSettings({ ignorePatterns: [".trash/**"] });
    expect(settings.ignorePatterns).toContain("*.conflict.*");
    expect(settings.ignorePatterns).toContain("**/*.conflict.*");
  });
});
