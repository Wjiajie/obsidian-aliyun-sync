import type { Vault } from "obsidian";
import { normalizePath, TFile, TFolder } from "obsidian";
import { shouldSkipAutoRenamedPath } from "../lib/autoRenamedDuplicate";
import { hashBuffer } from "../lib/hash";
import { matchesIgnore, normalizeVaultPath, parentPath } from "../lib/path";
import { CONFIG_DIR_TOKEN } from "../settings";
import type { AliyunSyncSettings, LocalAdapter, LocalEntry, SyncEntity } from "../types";
import {
  isManifestEntryFresh,
  LOCAL_MANIFEST_PATH,
  parseLocalManifest,
  serializeLocalManifest,
  type LocalManifestData
} from "./localManifest";

export class LocalVaultAdapter implements LocalAdapter {
  private manifest?: LocalManifestData;
  private manifestLoadPromise?: Promise<LocalManifestData>;
  private manifestSaveQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly vault: Vault,
    private readonly getSettings: () => AliyunSyncSettings
  ) {}

  async list(): Promise<LocalEntry[]> {
    const settings = this.getSettings();
    const files = this.vault.getFiles();
    const entries: LocalEntry[] = [];
    const manifest = await this.getManifest();
    let manifestDirty = false;

    for (const folder of this.vault.getAllLoadedFiles()) {
      if (!(folder instanceof TFolder)) {
        continue;
      }
      const clean = normalizeVaultPath(folder.path);
      if (!clean) {
        continue;
      }
      if (!this.shouldInclude(clean) || this.isAutoRenamedDuplicate(clean)) {
        continue;
      }
      entries.push({
        path: clean,
        type: "folder",
        size: 0,
        mtime: 0
      });
    }

    for (const file of files) {
      if (!this.shouldInclude(file.path) || this.isAutoRenamedDuplicate(file.path)) {
        continue;
      }
      const clean = normalizeVaultPath(file.path);
      const size = file.stat.size;
      const mtime = file.stat.mtime;
      const cached = manifest.files[clean];
      let hash: string;
      if (isManifestEntryFresh(cached, clean, size, mtime)) {
        hash = cached.hash;
      } else {
        const content = await this.vault.adapter.readBinary(clean);
        hash = hashBuffer(content);
        manifest.files[clean] = {
          path: clean,
          type: "file",
          size,
          mtime,
          hash
        };
        manifestDirty = true;
      }
      entries.push({
        path: clean,
        type: "file",
        size,
        mtime,
        hash
      });
    }

    if (settings.includeObsidianConfig) {
      const hidden = await this.listAdapterFolder(this.configDir());
      for (const entry of hidden) {
        if (!entries.some((existing) => existing.path === entry.path) && this.shouldInclude(entry.path)) {
          entries.push(entry);
        }
      }
    }

    if (manifestDirty) {
      await this.saveManifest(manifest);
    }
    return entries.sort((a, b) => a.path.localeCompare(b.path));
  }

  async updateManifestPaths(paths: string[]): Promise<void> {
    const manifest = await this.getManifest();
    let changed = false;
    const uniquePaths = Array.from(
      new Set(paths.map((path) => normalizeVaultPath(path)).filter((path) => path.length > 0))
    );

    for (const clean of uniquePaths) {
      const abstract = this.vault.getAbstractFileByPath(clean);
      if (!abstract) {
        changed = this.removeManifestPath(manifest, clean) || changed;
        continue;
      }
      if (abstract instanceof TFolder) {
        const prefix = `${clean}/`;
        const files = this.vault.getFiles().filter((file) => normalizeVaultPath(file.path).startsWith(prefix));
        for (const file of files) {
          changed = (await this.updateManifestFile(manifest, file)) || changed;
        }
        continue;
      }
      if (abstract instanceof TFile) {
        if (!this.shouldInclude(abstract.path) || this.isAutoRenamedDuplicate(abstract.path)) {
          changed = this.removeManifestPath(manifest, clean) || changed;
          continue;
        }
        changed = (await this.updateManifestFile(manifest, abstract)) || changed;
      }
    }

    if (changed) {
      await this.saveManifest(manifest);
    }
  }

  async read(path: string): Promise<ArrayBuffer> {
    return this.vault.adapter.readBinary(normalizeVaultPath(path));
  }

  async write(path: string, data: ArrayBuffer, mtime?: number): Promise<SyncEntity> {
    const clean = normalizeVaultPath(path);
    await this.ensureParent(clean);
    await this.vault.adapter.writeBinary(clean, data, mtime ? { mtime } : undefined);
    const stat = await this.vault.adapter.stat(clean);
    const hash = hashBuffer(data);
    const entity: SyncEntity = {
      path: clean,
      type: "file",
      size: stat?.size ?? data.byteLength,
      mtime: stat?.mtime ?? mtime ?? Date.now(),
      hash
    };
    if (this.shouldInclude(clean)) {
      const manifest = await this.getManifest();
      manifest.files[clean] = {
        path: clean,
        type: "file",
        size: entity.size,
        mtime: entity.mtime,
        hash
      };
      await this.saveManifest(manifest);
    }
    return entity;
  }

  async delete(path: string): Promise<void> {
    const clean = normalizeVaultPath(path);
    if (!clean) {
      return;
    }
    const stat = await this.vault.adapter.stat(clean);
    if (!stat) {
      return;
    }
    if (stat.type === "folder") {
      await this.vault.adapter.rmdir(clean, true);
    } else {
      await this.vault.adapter.remove(clean);
    }
    const manifest = await this.getManifest();
    if (this.removeManifestPath(manifest, clean)) {
      await this.saveManifest(manifest);
    }
  }

  async mkdir(path: string): Promise<void> {
    const clean = normalizeVaultPath(path);
    if (clean && !(await this.vault.adapter.exists(clean))) {
      await this.ensureFolder(clean);
    }
  }

  private async getManifest(): Promise<LocalManifestData> {
    if (this.manifest) {
      return this.manifest;
    }
    if (!this.manifestLoadPromise) {
      this.manifestLoadPromise = (async () => {
        let raw: string | null = null;
        try {
          raw = await this.vault.adapter.read(LOCAL_MANIFEST_PATH);
        } catch {
          // Manifest does not exist yet.
        }
        const manifest = parseLocalManifest(raw);
        this.manifest = manifest;
        return manifest;
      })();
    }
    return this.manifestLoadPromise;
  }

  private async saveManifest(manifest: LocalManifestData): Promise<void> {
    manifest.updatedAt = Date.now();
    const text = serializeLocalManifest(manifest);
    const writeTask = this.manifestSaveQueue.then(async () => {
      const dir = ".obsidian-aliyun-sync";
      if (!(await this.vault.adapter.exists(dir))) {
        await this.vault.adapter.mkdir(dir);
      }
      await this.vault.adapter.write(LOCAL_MANIFEST_PATH, text);
    });
    this.manifestSaveQueue = writeTask.catch(() => undefined);
    await this.manifestSaveQueue;
  }

  private async updateManifestFile(manifest: LocalManifestData, file: TFile): Promise<boolean> {
    const clean = normalizeVaultPath(file.path);
    try {
      const stat = await this.vault.adapter.stat(clean);
      if (!stat || stat.type !== "file") {
        return this.removeManifestPath(manifest, clean);
      }
      const data = await this.vault.adapter.readBinary(clean);
      const entry = {
        path: clean,
        type: "file" as const,
        size: stat.size,
        mtime: stat.mtime,
        hash: hashBuffer(data)
      };
      const previous = manifest.files[clean];
      if (
        previous &&
        previous.size === entry.size &&
        previous.mtime === entry.mtime &&
        previous.hash === entry.hash
      ) {
        return false;
      }
      manifest.files[clean] = entry;
      return true;
    } catch {
      return this.removeManifestPath(manifest, clean);
    }
  }

  private removeManifestPath(manifest: LocalManifestData, path: string): boolean {
    let changed = false;
    const prefix = `${path}/`;
    for (const key of Object.keys(manifest.files)) {
      if (key === path || key.startsWith(prefix)) {
        delete manifest.files[key];
        changed = true;
      }
    }
    return changed;
  }

  private shouldInclude(path: string): boolean {
    const settings = this.getSettings();
    const clean = normalizeVaultPath(path);
    const configDir = this.configDir();
    if (!settings.includeObsidianConfig && clean.startsWith(`${configDir}/`)) {
      return false;
    }
    if (matchesIgnore(clean, this.expandConfigDirPatterns(settings.ignorePatterns))) {
      return false;
    }
    if (settings.syncScopes.length === 0 || settings.syncScopes.includes("/")) {
      return true;
    }
    return settings.syncScopes.some((scope) => {
      const cleanScope = normalizeVaultPath(scope);
      return clean === cleanScope || clean.startsWith(`${cleanScope}/`);
    });
  }

  private async listAdapterFolder(path: string): Promise<LocalEntry[]> {
    if (!(await this.vault.adapter.exists(path))) {
      return [];
    }
    const listed = await this.vault.adapter.list(path);
    const entries: LocalEntry[] = [];
    for (const filePath of listed.files) {
      const clean = normalizeVaultPath(filePath);
      if (this.isAutoRenamedDuplicate(clean)) {
        continue;
      }
      const stat = await this.vault.adapter.stat(clean);
      const data = await this.vault.adapter.readBinary(clean);
      entries.push({
        path: clean,
        type: "file",
        size: stat?.size ?? data.byteLength,
        mtime: stat?.mtime ?? Date.now(),
        hash: hashBuffer(data)
      });
    }
    for (const folderPath of listed.folders) {
      if (this.isAutoRenamedDuplicate(folderPath)) {
        continue;
      }
      entries.push({
        path: normalizeVaultPath(folderPath),
        type: "folder",
        size: 0,
        mtime: 0
      });
      entries.push(...(await this.listAdapterFolder(folderPath)));
    }
    return entries;
  }

  private async ensureParent(path: string): Promise<void> {
    const parent = parentPath(path);
    if (parent) {
      await this.ensureFolder(parent);
    }
  }

  private async ensureFolder(path: string): Promise<void> {
    const clean = normalizeVaultPath(path);
    const parts = clean.split("/");
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      const normalized = normalizePath(current);
      if (!(await this.vault.adapter.exists(normalized))) {
        await this.vault.adapter.mkdir(normalized);
      }
    }
  }

  private isAutoRenamedDuplicate(path: string): boolean {
    return shouldSkipAutoRenamedPath(path, (candidate) => this.vault.getAbstractFileByPath(candidate) !== null);
  }

  private configDir(): string {
    return normalizeVaultPath(this.vault.configDir);
  }

  private expandConfigDirPatterns(patterns: string[]): string[] {
    const configDir = this.configDir();
    return patterns.map((pattern) => pattern.split(CONFIG_DIR_TOKEN).join(configDir));
  }
}

export function fileToLocalEntry(file: TFile): LocalEntry {
  return {
    path: normalizeVaultPath(file.path),
    type: "file",
    size: file.stat.size,
    mtime: file.stat.mtime
  };
}
