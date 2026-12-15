import { describe, expect, it } from "vitest";
import {
  applyRemoteChanges,
  createManifestFromRemoteEntries,
  mergeCloudManifests,
  parseDeviceCloudManifest,
  remoteEntriesMatch,
  serializeDeviceCloudManifest
} from "../src/sync/cloudManifest";
import type { RemoteEntry } from "../src/types";

function remote(path: string, hash: string, mtime = 1000): RemoteEntry {
  return {
    path,
    type: "file",
    size: hash.length,
    mtime,
    hash,
    remoteId: `id-${path}`
  };
}

describe("cloud manifest", () => {
  it("round-trips a device manifest", () => {
    const manifest = createManifestFromRemoteEntries([remote("a.md", "H1")], "device-a", "A", 100);
    const parsed = parseDeviceCloudManifest(serializeDeviceCloudManifest(manifest));
    expect(parsed?.deviceId).toBe("device-a");
    expect(parsed?.entries["a.md"].hash).toBe("H1");
    expect(parseDeviceCloudManifest("not-json")).toBeNull();
  });

  it("merges entries from multiple devices using the latest updatedAt", () => {
    const a = createManifestFromRemoteEntries([remote("a.md", "OLD")], "device-a", "A", 100);
    const b = createManifestFromRemoteEntries([remote("a.md", "NEW")], "device-b", "B", 200);
    const merged = mergeCloudManifests([a, b]);
    expect(merged.entries.find((entry) => entry.path === "a.md")?.hash).toBe("NEW");
  });

  it("keeps tombstones newer than older entries and removes deleted paths from entries", () => {
    const a = createManifestFromRemoteEntries([remote("a.md", "OLD")], "device-a", "A", 100);
    const b = createManifestFromRemoteEntries([], "device-b", "B", 200);
    b.entries["a.md"] = {
      path: "a.md",
      deleted: true,
      updatedAt: 300,
      updatedBy: "device-b"
    };
    const merged = mergeCloudManifests([a, b]);
    expect(merged.entries).toHaveLength(0);
    expect(merged.records["a.md"].deleted).toBe(true);
  });

  it("applies upserts and deletes to a device manifest", () => {
    const base = createManifestFromRemoteEntries([remote("a.md", "OLD")], "device-a", "A", 100);
    const updated = applyRemoteChanges(
      base,
      [
        { kind: "upsert", path: "b.md", entry: remote("b.md", "NEW") },
        { kind: "delete", path: "a.md" }
      ],
      "device-a",
      "A",
      200
    );
    expect(updated.entries["b.md"].hash).toBe("NEW");
    expect(updated.entries["a.md"].deleted).toBe(true);
    expect(updated.revision).toBe(2);
  });

  it("compares remote entries by hash when available", () => {
    const hashA = "A".repeat(40);
    const hashB = "B".repeat(40);
    expect(remoteEntriesMatch(remote("a.md", hashA), remote("a.md", hashA))).toBe(true);
    expect(remoteEntriesMatch(remote("a.md", hashA), remote("a.md", hashB))).toBe(false);
    expect(remoteEntriesMatch(undefined, null)).toBe(true);
    expect(remoteEntriesMatch(remote("a.md", hashA), null)).toBe(false);
  });
});
