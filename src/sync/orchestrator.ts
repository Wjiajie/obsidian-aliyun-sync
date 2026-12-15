import { Notice } from "obsidian";
import { encodeText } from "../lib/hash";
import { matchesIgnore } from "../lib/path";
import { createRemoteMetadata, serializeRemoteMetadata } from "./remoteMetadata";
import { buildSyncPlan } from "./planner";
import { SyncExecutor, type SyncExecutionResult } from "./executor";
import { SyncJournal } from "./journal";
import type { AliyunSyncSettings, LocalAdapter, RemoteAdapter, SyncEntity, SyncJournalData, SyncProgress, SyncRunOptions, SyncTrigger } from "../types";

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
      const [locals, remotes] = await Promise.all([this.local.list(), this.remote.list("")]);
      const filteredRemotes = remotes.filter((entry) => !matchesIgnore(entry.path, settings.ignorePatterns));
      log(`scan local=${locals.length} remote=${filteredRemotes.length}`);
      this.reportProgress({ phase: "plan", message: "生成同步计划", current: 3, total: 5 });
      const journal = this.getJournal();
      const plan = buildSyncPlan(locals, filteredRemotes, journal.records, settings, options);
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
        `execute done applied=${result.applied} skipped=${result.skipped} failed=${result.failed} conflicts=${result.conflicts} verificationFailures=${result.verificationFailures.length}`
      );
      this.reportProgress({ phase: "metadata", message: "写入同步记录", current: 4, total: 5 });
      await this.writeRemoteMetadata();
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

  private async writeRemoteMetadata(): Promise<void> {
    const settings = this.getSettings();
    const metadata = createRemoteMetadata(this.getJournal().toJSON().vaultId, settings.deviceId, settings.deviceName);
    await this.remote.mkdir(".obsidian-aliyun-sync");
    await this.remote.write(
      ".obsidian-aliyun-sync/meta.json",
      encodeText(serializeRemoteMetadata(metadata)),
      { mtime: metadata.updatedAt }
    );
  }
}

function describeEntity(entity: SyncEntity | undefined): string {
  if (!entity) {
    return "none";
  }
  return `${entity.type}:size=${entity.size}:mtime=${entity.mtime}:hash=${entity.hash ?? "none"}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
