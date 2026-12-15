import { describe, expect, it } from "vitest";
import {
  createEmptyManifest,
  isManifestEntryFresh,
  parseLocalManifest,
  serializeLocalManifest
} from "../src/local/localManifest";

const HASH = "A".repeat(40);

describe("local manifest", () => {
  it("parses valid manifest data and falls back on invalid data", () => {
    const manifest = createEmptyManifest();
    manifest.files["a.md"] = {
      path: "a.md",
      type: "file",
      size: 1,
      mtime: 2,
      hash: HASH
    };
    const parsed = parseLocalManifest(serializeLocalManifest(manifest));
    expect(parsed.files["a.md"].hash).toBe(HASH);

    expect(parseLocalManifest("not-json").files).toEqual({});
    expect(parseLocalManifest('{"version":99,"files":{}}').files).toEqual({});
  });

  it("only treats entries with matching path, size, mtime and valid hash as fresh", () => {
    const entry = { path: "a.md", type: "file" as const, size: 1, mtime: 2, hash: HASH };
    expect(isManifestEntryFresh(entry, "a.md", 1, 2)).toBe(true);
    expect(isManifestEntryFresh(entry, "a.md", 2, 2)).toBe(false);
    expect(isManifestEntryFresh(entry, "a.md", 1, 3)).toBe(false);
    expect(isManifestEntryFresh({ ...entry, hash: "bad" }, "a.md", 1, 2)).toBe(false);
  });
});
