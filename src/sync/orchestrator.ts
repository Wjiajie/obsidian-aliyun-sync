import { Notice } from "obsidian";
import { decodeText, encodeText, hashBuffer } from "../lib/hash";
import { matchesIgnore } from "../lib/path";
import { buildSyncPlan } from "./planner";
import { SyncExecutor, type SyncExecutionResult } from "./executor";
import { SyncJournal } from "./journal";
import {
  applyRemoteChanges,
  CLOUD_MANIFEST_DIR,
  createManifestFromRemoteEntries,
  manifestPathForDevice,
  mergeCloudManifests,
  parseDeviceCloudManifest,
  remoteEntriesMatch,
  serializeDeviceCloudManifest,
  type CloudManifestSnapshot,
  type DeviceCloudManifest
} from "./cloudManifest";
import type {
  AliyunSyncSettings,
  LocalAdapter,
  RemoteAdapter,
  RemoteChange,
  RemoteEntry,
  SyncEntity,
  SyncJournalData,
  SyncProgress,
  SyncRunOptions,
  SyncTrigger
} from "../types";

const VERIFY_OPERATION_KINDS = new Set([
  "upload",
  "mkdir-remote",
  "delete-local",
  "delete-remote",
  "merge-markdown",
  "duplicate-conflict"
]);

export class SyncOrchestrator {
  private running = false;

  constructor(
    private readonly local: LocalAdapter,
    private readonly remote: RemoteAdapter,
    private readonly getSettings: () => AliyunSyncSettings,
    private readonly getJournal: () => SyncJournal,
    private readonly persistJournal: (data: SyncJournalData) => Promise<void>,
    private readonly saveSummary: (summary: string) => Promise<void>,
    private readonly reportProgress: (progress: SyncProgress) => void = () => undefined,
    private readonly appendLog: (text: string) => Promise<void> = async () => undefined
  ) {}

  async run(trigger: SyncTrigger, options: SyncRunOptions = {}): Promise<SyncExecutionResult> {
    if (this.running) {
      throw new Error("同步正在进行中");
    }
    this.running = true;
    const logLines: string[] = [];
    const log = (message: string) => logLines.push(`[${new Date().toISOString()}] ${message}`);
    try {
      const settings = this.getSettings();
      log(`sync start trigger=${trigger} options=${JSON.stringify(options)}`);
      this.reportProgress({ phase: "auth", message: "连接阿里云盘", current: 1, total: 5 });
      await this.remote.refreshAuthIfNeeded();
      this.reportProgress({ phase: "scan", message: "扫描本地和云端文件", current: 2, total: 5 });

      const [locals, loadedManifest] = await Promise.all([
        this.local.list(),
        options.rebuildManifest ? Promise.resolve(null) : this.loadCloudManifest(log)
      ]);
      let manifestSnapshot = loadedManifest;
      let manifestFromScan = false;
      let remotes: RemoteEntry[];
      if (manifestSnapshot) {
        remotes = manifestSnapshot.entries;
        log(`manifest loaded devices=${manifestSnapshot.manifests.length} remote=${remotes.length}`);
      } else {
        remotes = await this.remote.list("");
        manifestFromScan = true;
        log(`manifest unavailable or rebuild requested, full scan remote=${remotes.length}`);
      }
      let filteredRemotes = remotes.filter((entry) => !matchesIgnore(entry.path, settings.ignorePatterns));
      log(`scan local=${locals.length} remote=${filteredRemotes.length} fromManifest=${Boolean(manifestSnapshot)}`);

      this.reportProgress({ phase: "plan", message: "生成同步计划", current: 3, total: 5 });
      const journal = this.getJournal();
      let plan = buildSyncPlan(locals, filteredRemotes, journal.records, settings, options);

      if (manifestSnapshot && plan.operations.length > 0) {
        const mismatch = await this.verifyPlanAgainstRemote(plan);
        if (mismatch) {
          log(`manifest mismatch, fallback to full scan: ${mismatch}`);
          remotes = await this.remote.list("");
          filteredRemotes = remotes.filter((entry) => !matchesIgnore(entry.path, settings.ignorePatterns));
          plan = buildSyncPlan(locals, filteredRemotes, journal.records, settings, options);
          manifestSnapshot = null;
          manifestFromScan = true;
          log(`rescan local=${locals.length} remote=${filteredRemotes.length} operations=${plan.operations.length}`);
        }
      }

      for (const operation of plan.operations) {
        log(
          `plan kind=${operation.kind} path=${JSON.stringify(operation.path)} reason=${JSON.stringify(operation.reason)} local=${describeEntity(operation.local)} remote=${describeEntity(operation.remote)} baseLocal=${describeEntity(operation.base?.local)} baseRemote=${describeEntity(operation.base?.remote)}`
        );
      }

      const executor = new SyncExecutor(this.local, this.remote, journal, this.getSettings, this.reportProgress, log);
      const result = await executor.execute(plan);
      for (const message of result.messages) {
        log(`result message=${message}`);
      }
      log(
        `execute done applied=${result.applied} skipped=${result.skipped} failed=${result.failed} conflicts=${result.conflicts} verificationFailures=${result.verificationFailures.length} remoteChanges=${result.remoteChanges.length}`
      );

      this.reportProgress({ phase: "metadata", message: "写入同步记录", current: 4, total: 5 });
      await this.updateCloudManifest(settings, manifestSnapshot, manifestFromScan, filteredRemotes, result.remoteChanges, log);
      await this.persistJournal(journal.toJSON());

      const summary = [
        `${new Date().toLocaleString()} (${trigger})`,
        `上传 ${plan.summary.upload}`,
        `下载 ${plan.summary.download}`,
        `冲突 ${plan.summary.conflicts}`,
        `本地删除 ${plan.summary.deleteLocal}`,
        `云端删除 ${plan.summary.deleteRemote}`,
        `执行 ${result.applied}`,
        `失败 ${result.failed}`
      ].join(" / ");
      log(`sync done summary=${summary}`);
      await this.saveSummary(summary);
      this.reportProgress({ phase: "done", message: "同步完成", current: 5, total: 5 });
      if (settings.showSyncCompletionNotice) {
        new Notice(`阿里云盘同步完成: ${summary}`);
      }
      return result;
    } catch (error) {
      log(`sync failed error=${messageOf(error)}`);
      throw error;
    } finally {
      this.running = false;
      try {
        if (logLines.length > 0) {
          await this.appendLog(`${logLines.join("\n")}\n`);
        }
      } catch {
        // Logging must never break sync.
      }
    }
  }

  private async loadCloudManifest(log: (message: string) => void): Promise<CloudManifestSnapshot | null> {
    try {
      const listed = await this.remote.list(CLOUD_MANIFEST_DIR);
      const files = listed.filter((entry) => entry.type === "file" && entry.path.endsWith(".json"));
      if (files.length === 0) {
        return null;
      }
      const manifests: DeviceCloudManifest[] = [];
      for (const file of files) {
        const data = await this.remote.read(file.path);
        if (file.hash && hashBuffer(data) !== file.hash.toUpperCase()) {
          log(`manifest hash mismatch path=${file.path}`);
          return null;
        }
        const parsed = parseDeviceCloudManifest(decodeText(data));
        if (!parsed) {
          log(`manifest parse failed path=${file.path}`);
          return null;
        }
        manifests.push(parsed);
      }
      const merged = mergeCloudManifests(manifests);
      const own = manifests.find((manifest) => manifest.deviceId === this.getSettings().deviceId);
      log(`manifest parsed devices=${manifests.length} entries=${merged.entries.length}`);
      return {
        entries: merged.entries,
        records: merged.records,
        manifests,
        own
      };
    } catch (error) {
      log(`manifest load failed error=${messageOf(error)}`);
      return null;
    }
  }

  private async verifyPlanAgainstRemote(plan: ReturnType<typeof buildSyncPlan>): Promise<string | null> {
    for (const operation of plan.operations) {
      if (!VERIFY_OPERATION_KINDS.has(operation.kind)) {
        continue;
      }
      let current: RemoteEntry | null;
      try {
        current = await this.remote.stat(operation.path);
      } catch (error) {
        return `stat failed path=${operation.path} error=${messageOf(error)}`;
      }
      const expected = operation.remote ?? null;
      if (!remoteEntriesMatch(expected, current)) {
        return `path=${operation.path} expected=${describeRemote(expected)} actual=${describeRemote(current)}`;
      }
    }
    return null;
  }

  private async updateCloudManifest(
    settings: AliyunSyncSettings,
    snapshot: CloudManifestSnapshot | null,
    fromScan: boolean,
    filteredRemotes: RemoteEntry[],
    changes: RemoteChange[],
    log: (message: string) => void
  ): Promise<void> {
    const now = Date.now();
    let own: DeviceCloudManifest | undefined;
    if (fromScan) {
      own = createManifestFromRemoteEntries(filteredRemotes, settings.deviceId, settings.deviceName, now);
      if (changes.length > 0) {
        own = applyRemoteChanges(own, changes, settings.deviceId, settings.deviceName, now);
      }
    } else if (changes.length > 0) {
      own = applyRemoteChanges(snapshot?.own, changes, settings.deviceId, settings.deviceName, now);
    }

    if (!own) {
      log("manifest unchanged, skip write");
      return;
    }

    const manifestPath = manifestPathForDevice(settings.deviceId);
    try {
      await this.remote.mkdir(CLOUD_MANIFEST_DIR);
      await this.remote.write(
        manifestPath,
        encodeText(serializeDeviceCloudManifest(own)),
        { mtime: now }
      );
      log(
        `manifest written path=${manifestPath} revision=${own.revision} entries=${Object.keys(own.entries).length} changes=${changes.length} fromScan=${fromScan}`
      );
    } catch (error) {
      log(`manifest write failed error=${messageOf(error)}`);
    }
  }
}

function describeEntity(entity: SyncEntity | undefined): string {
  if (!entity) {
    return "none";
  }
  return `${entity.type}:size=${entity.size}:mtime=${entity.mtime}:hash=${entity.hash ?? "none"}`;
}

function describeRemote(entity: SyncEntity | null | undefined): string {
  if (!entity) {
    return "none";
  }
  return `${entity.type}:size=${entity.size}:mtime=${entity.mtime}:hash=${entity.hash ?? "none"}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
