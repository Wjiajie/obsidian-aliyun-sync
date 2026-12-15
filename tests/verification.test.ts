import { describe, expect, it } from "vitest";
import { hashBuffer } from "../src/lib/hash";
import {
  createLocalChangedFailure,
  createRemoteVerificationFailure
} from "../src/sync/verification";
import type { SyncEntity } from "../src/types";

function entity(path: string, data: ArrayBuffer): SyncEntity {
  return {
    path,
    type: "file",
    size: data.byteLength,
    mtime: 1,
    hash: hashBuffer(data)
  };
}

function encode(content: string): ArrayBuffer {
  return new TextEncoder().encode(content).buffer;
}

describe("download verification", () => {
  it("accepts data that matches expected size and hash", () => {
    const data = encode("hello");
    expect(createRemoteVerificationFailure("a.md", data, entity("a.md", data))).toBeNull();
  });

  it("reports a size mismatch before comparing hashes", () => {
    const data = encode("hello");
    const expected = { ...entity("a.md", data), size: 4 };
    const failure = createRemoteVerificationFailure("a.md", data, expected);
    expect(failure?.kind).toBe("size-mismatch");
    expect(failure?.expectedSize).toBe(4);
    expect(failure?.actualSize).toBe(5);
  });

  it("reports a missing expected hash", () => {
    const data = encode("hello");
    const expected = { ...entity("a.md", data), hash: undefined };
    expect(createRemoteVerificationFailure("a.md", data, expected)?.kind).toBe("missing-hash");
  });

  it("reports a hash mismatch with both hashes", () => {
    const data = encode("tampered");
    const expected = entity("a.md", encode("expected"));
    const failure = createRemoteVerificationFailure("a.md", data, expected);
    expect(failure?.kind).toBe("hash-mismatch");
    expect(failure?.expectedHash).toBe(hashBuffer(encode("expected")));
    expect(failure?.actualHash).toBe(hashBuffer(data));
  });

  it("detects local changes against the planned local hash", () => {
    const expected = entity("a.md", encode("old local"));
    const data = encode("new local");
    const failure = createLocalChangedFailure("a.md", data, expected);
    expect(failure?.kind).toBe("local-changed");
    expect(failure?.expectedHash).toBe(hashBuffer(encode("old local")));
    expect(failure?.actualHash).toBe(hashBuffer(data));
  });
});
