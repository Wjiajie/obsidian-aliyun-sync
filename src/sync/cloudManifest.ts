import type { RemoteChange, RemoteEntry, SyncEntity } from "../types";

export const CLOUD_MANIFEST_VERSION = 1;
export const CLOUD_MANIFEST_DIR = ".obsidian-aliyun-sync/manifests";

export interface CloudManifestRecord {
  path: string;
  type?: "file" | "folder";
  size?: number;
  mtime?: number;
  hash?: string;
  remoteId?: string;
  deleted?: boolean;
  updatedAt: number;
  updatedBy?: string;
}

export interface DeviceCloudManifest {
  version: typeof CLOUD_MANIFEST_VERSION;
  deviceId: string;
  deviceName: string;
  revision: number;
  updatedAt: number;
  entries: Record<string, CloudManifestRecord>;
}

export interface CloudManifestSnapshot {
  entries: RemoteEntry[];
  records: Record<string, CloudManifestRecord>;
  manifests: DeviceCloudManifest[];
  own?: DeviceCloudManifest;
}

export function manifestPathForDevice(deviceId: string): string {
  const safe = deviceId.replace(/[^a-zA-Z0-9._-]/g, "_") || "device";
  return `${CLOUD_MANIFEST_DIR}/${safe}.json`;
}

export function parseDeviceCloudManifest(raw: string): DeviceCloudManifest | null {
  try {
    const parsed = JSON.parse(raw) as Partial<DeviceCloudManifest> | null;
    if (
      !parsed ||
      parsed.version !== CLOUD_MANIFEST_VERSION ||
      typeof parsed.deviceId !== "string" ||
      !parsed.entries ||
      typeof parsed.entries !== "object"
    ) {
      return null;
    }
    return {
      version: CLOUD_MANIFEST_VERSION,
      deviceId: parsed.deviceId,
      deviceName: typeof parsed.deviceName === "string" ? parsed.deviceName : "",
      revision: Number(parsed.revision) || 0,
      updatedAt: Number(parsed.updatedAt) || 0,
      entries: parsed.entries as Record<string, CloudManifestRecord>
    };
  } catch {
    return null;
  }
}

export function serializeDeviceCloudManifest(manifest: DeviceCloudManifest): string {
  return JSON.stringify(manifest);
}

export function createManifestFromRemoteEntries(
  entries: RemoteEntry[],
  deviceId: string,
  deviceName: string,
  now = Date.now()
): DeviceCloudManifest {
  const records: Record<string, CloudManifestRecord> = {};
  for (const entry of entries) {
    records[entry.path] = recordFromRemoteEntry(entry, now, deviceId);
  }
  return {
    version: CLOUD_MANIFEST_VERSION,
    deviceId,
    deviceName,
    revision: 1,
    updatedAt: now,
    entries: records
  };
}

export function mergeCloudManifests(manifests: DeviceCloudManifest[]): {
  records: Record<string, CloudManifestRecord>;
  entries: RemoteEntry[];
} {
  const records: Record<string, CloudManifestRecord> = {};
  for (const manifest of manifests) {
    for (const [path, raw] of Object.entries(manifest.entries)) {
      if (!raw || typeof raw !== "object") {
        continue;
      }
      const record: CloudManifestRecord = {
        ...raw,
        path: raw.path || path,
        updatedBy: raw.updatedBy ?? manifest.deviceId
      };
      const existing = records[path];
      if (!existing || compareRecords(record, existing) > 0) {
        records[path] = record;
      }
    }
  }

  for (const record of Object.values(records)) {
    if (!record.deleted) {
      continue;
    }
    const prefix = `${record.path}/`;
    for (const [otherPath, other] of Object.entries(records)) {
      if (otherPath.startsWith(prefix) && other.updatedAt <= record.updatedAt) {
        delete records[otherPath];
      }
    }
  }

  const entries: RemoteEntry[] = [];
  for (const record of Object.values(records)) {
    if (record.deleted || !record.type) {
      continue;
    }
    entries.push({
      path: record.path,
      type: record.type,
      size: record.size ?? 0,
      mtime: record.mtime ?? 0,
      hash: record.hash,
      remoteId: record.remoteId ?? ""
    });
  }
  return { records, entries };
}

export function applyRemoteChanges(
  own: DeviceCloudManifest | undefined,
  changes: RemoteChange[],
  deviceId: string,
  deviceName: string,
  now = Date.now()
): DeviceCloudManifest {
  const manifest: DeviceCloudManifest = own
    ? {
        ...own,
        entries: { ...own.entries }
      }
    : {
        version: CLOUD_MANIFEST_VERSION,
        deviceId,
        deviceName,
        revision: 0,
        updatedAt: 0,
        entries: {}
      };

  for (const change of changes) {
    if (change.kind === "delete") {
      const prefix = `${change.path}/`;
      manifest.entries[change.path] = {
        path: change.path,
        deleted: true,
        updatedAt: now,
        updatedBy: deviceId
      };
      for (const key of Object.keys(manifest.entries)) {
        if (key.startsWith(prefix)) {
          manifest.entries[key] = {
            path: key,
            deleted: true,
            updatedAt: now,
            updatedBy: deviceId
          };
        }
      }
      continue;
    }
    if (change.entry) {
      manifest.entries[change.path] = recordFromRemoteEntry(change.entry, now, deviceId);
    }
  }

  manifest.deviceId = deviceId;
  manifest.deviceName = deviceName;
  manifest.revision = (own?.revision ?? 0) + 1;
  manifest.updatedAt = now;
  return manifest;
}

export function remoteEntriesMatch(a: SyncEntity | null | undefined, b: SyncEntity | null | undefined): boolean {
  if (!a || !b) {
    return !a && !b;
  }
  if (a.type !== b.type) {
    return false;
  }
  if (a.type === "folder") {
    return true;
  }
  if (isSha1(a.hash) && isSha1(b.hash)) {
    return a.hash.toUpperCase() === b.hash.toUpperCase();
  }
  return a.size === b.size && Math.floor(a.mtime / 1000) === Math.floor(b.mtime / 1000);
}

function recordFromRemoteEntry(entry: RemoteEntry, updatedAt: number, updatedBy: string): CloudManifestRecord {
  return {
    path: entry.path,
    type: entry.type,
    size: entry.size,
    mtime: entry.mtime,
    hash: entry.hash,
    remoteId: entry.remoteId,
    deleted: false,
    updatedAt,
    updatedBy
  };
}

function compareRecords(a: CloudManifestRecord, b: CloudManifestRecord): number {
  if (a.updatedAt !== b.updatedAt) {
    return a.updatedAt - b.updatedAt;
  }
  return (a.updatedBy ?? "").localeCompare(b.updatedBy ?? "");
}

function isSha1(value: string | undefined): value is string {
  return typeof value === "string" && /^[a-f0-9]{40}$/i.test(value);
}
