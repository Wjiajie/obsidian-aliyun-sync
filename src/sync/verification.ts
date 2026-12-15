import { hashBuffer } from "../lib/hash";
import type { SyncEntity } from "../types";

export type VerificationFailureKind =
  | "hash-mismatch"
  | "size-mismatch"
  | "missing-hash"
  | "local-changed";

export interface VerificationFailure {
  path: string;
  kind: VerificationFailureKind;
  expectedHash?: string;
  actualHash?: string;
  expectedSize?: number;
  actualSize?: number;
  message: string;
  quarantinePath?: string;
}

export class SyncVerificationError extends Error {
  readonly failure: VerificationFailure;

  constructor(failure: VerificationFailure) {
    super(failure.message);
    this.name = "SyncVerificationError";
    this.failure = failure;
  }
}

export function createRemoteVerificationFailure(
  path: string,
  data: ArrayBuffer,
  expected: SyncEntity | undefined
): VerificationFailure | null {
  const actualSize = data.byteLength;
  const actualHash = hashBuffer(data);
  if (!expected || expected.type !== "file") {
    return {
      path,
      kind: "missing-hash",
      actualHash,
      actualSize,
      message: "缺少云端文件信息，无法校验下载内容"
    };
  }
  if (expected.size !== actualSize) {
    return {
      path,
      kind: "size-mismatch",
      expectedHash: expected.hash,
      actualHash,
      expectedSize: expected.size,
      actualSize,
      message: "云端文件大小与预期不一致"
    };
  }
  if (!expected.hash) {
    return {
      path,
      kind: "missing-hash",
      actualHash,
      expectedSize: expected.size,
      actualSize,
      message: "云端文件缺少 SHA-1 hash，无法校验下载内容"
    };
  }
  const expectedHash = expected.hash.toUpperCase();
  if (actualHash !== expectedHash) {
    return {
      path,
      kind: "hash-mismatch",
      expectedHash,
      actualHash,
      expectedSize: expected.size,
      actualSize,
      message: "云端文件 SHA-1 校验失败"
    };
  }
  return null;
}

export function createLocalChangedFailure(
  path: string,
  data: ArrayBuffer,
  expected: SyncEntity | undefined
): VerificationFailure | null {
  if (!expected?.hash) {
    return null;
  }
  const expectedHash = expected.hash.toUpperCase();
  const actualHash = hashBuffer(data);
  if (actualHash === expectedHash) {
    return null;
  }
  return {
    path,
    kind: "local-changed",
    expectedHash,
    actualHash,
    expectedSize: expected.size,
    actualSize: data.byteLength,
    message: "本地文件在同步期间发生变化"
  };
}
