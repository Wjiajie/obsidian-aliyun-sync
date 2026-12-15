export const LOCAL_MANIFEST_PATH = ".obsidian-aliyun-sync/local-manifest.json";
export const LOCAL_MANIFEST_VERSION = 1;

export interface LocalManifestEntry {
  path: string;
  type: "file";
  size: number;
  mtime: number;
  hash: string;
}

export interface LocalManifestData {
  version: typeof LOCAL_MANIFEST_VERSION;
  updatedAt: number;
  files: Record<string, LocalManifestEntry>;
}

export function createEmptyManifest(): LocalManifestData {
  return {
    version: LOCAL_MANIFEST_VERSION,
    updatedAt: 0,
    files: {}
  };
}

export function parseLocalManifest(raw: string | null): LocalManifestData {
  if (!raw) {
    return createEmptyManifest();
  }
  try {
    const parsed = JSON.parse(raw) as Partial<LocalManifestData> | null;
    if (!parsed || parsed.version !== LOCAL_MANIFEST_VERSION || !parsed.files || typeof parsed.files !== "object") {
      return createEmptyManifest();
    }
    return {
      version: LOCAL_MANIFEST_VERSION,
      updatedAt: Number(parsed.updatedAt) || 0,
      files: parsed.files as Record<string, LocalManifestEntry>
    };
  } catch {
    return createEmptyManifest();
  }
}

export function serializeLocalManifest(manifest: LocalManifestData): string {
  return JSON.stringify(manifest);
}

export function isManifestEntryFresh(
  entry: LocalManifestEntry | undefined,
  path: string,
  size: number,
  mtime: number
): entry is LocalManifestEntry {
  return Boolean(
    entry &&
      entry.path === path &&
      entry.type === "file" &&
      entry.size === size &&
      entry.mtime === mtime &&
      /^[a-f0-9]{40}$/i.test(entry.hash)
  );
}
