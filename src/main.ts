import { App, Modal, Notice, Plugin, PluginSettingTab, Setting } from "obsidian";
import { AliyunDriveAdapter } from "./remote/aliyunDriveAdapter";
import { LocalVaultAdapter } from "./local/localVaultAdapter";
import { SyncJournal } from "./sync/journal";
import { SyncOrchestrator } from "./sync/orchestrator";
import { formatSyncProgress } from "./sync/progress";
import { DEFAULT_SETTINGS, normalizeSettings } from "./settings";
import type { AliyunSyncSettings, AuthState, SyncJournalData, SyncProgress, SyncRunOptions, SyncTrigger } from "./types";
import type { VerificationFailure } from "./sync/verification";

interface PluginData {
  settings?: Partial<AliyunSyncSettings>;
  journal?: SyncJournalData;
}

export default class AliyunSyncPlugin extends Plugin {
  settings: AliyunSyncSettings = DEFAULT_SETTINGS;
  journal: SyncJournal = SyncJournal.empty("default");
  private remote!: AliyunDriveAdapter;
  private local!: LocalVaultAdapter;
  private orchestrator!: SyncOrchestrator;
  private statusEl?: HTMLElement;

  async onload(): Promise<void> {
    await this.loadPluginData();
    this.local = new LocalVaultAdapter(this.app.vault, () => this.settings);
    this.remote = new AliyunDriveAdapter(
      () => this.settings,
      async (auth) => this.saveAuth(auth)
    );
    this.orchestrator = new SyncOrchestrator(
      this.local,
      this.remote,
      () => this.settings,
      () => this.journal,
      async (journal) => this.saveJournal(journal),
      async (summary) => {
        this.settings.lastSyncSummary = summary;
        await this.saveSettings();
        this.setStatus(summary);
      },
      (progress) => this.handleSyncProgress(progress),
      async (text) => this.appendSyncLog(text)
    );

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass("aliyun-sync-status");
    this.setStatus("阿里云盘同步已加载");
    this.addRibbonIcon("cloud", "同步到阿里云盘", () => void this.runSync("manual"));

    this.addSettingTab(new AliyunSyncSettingTab(this.app, this));
    this.registerCommands();
    this.registerProtocolHandler();
    this.registerLocalManifestWatcher();
  }

  async startAuth(): Promise<void> {
    try {
      await this.remote.authenticate();
      new Notice("阿里云盘连接成功，refresh_token 已可用");
      this.setStatus("阿里云盘已连接");
    } catch (error) {
      new Notice(`无法连接阿里云盘: ${messageOf(error)}`);
    }
  }

  async testConnection(): Promise<void> {
    const result = await this.remote.checkConnectivity();
    new Notice(result.message);
    this.setStatus(result.message);
  }

  async runSync(trigger: SyncTrigger, options: SyncRunOptions = {}): Promise<void> {
    try {
      this.setStatus("正在同步...");
      this.statusEl?.addClass("is-syncing");
      const result = await this.orchestrator.run(trigger, options);
      if (result.verificationFailures.length > 0) {
        new SyncVerificationModal(
          this.app,
          result.verificationFailures,
          () => void this.runSync("manual")
        ).open();
      }
    } catch (error) {
      const message = messageOf(error);
      if (message.includes("同步正在进行中")) {
        this.setStatus("同步已在进行中");
        return;
      }
      new Notice(`同步失败: ${message}`);
      this.setStatus(`同步失败: ${message}`);
    } finally {
      this.statusEl?.removeClass("is-syncing");
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData({
      settings: this.settings,
      journal: this.journal.toJSON()
    } satisfies PluginData);
  }

  private async loadPluginData(): Promise<void> {
    const data = (await this.loadData()) as PluginData | null;
    this.settings = normalizeSettings(data?.settings);
    this.journal = SyncJournal.fromUnknown(this.settings.deviceId, data?.journal);
  }

  private async saveAuth(auth: AuthState): Promise<void> {
    this.settings.auth = auth;
    await this.saveSettings();
  }

  private async saveJournal(journal: SyncJournalData): Promise<void> {
    this.journal = new SyncJournal(journal);
    await this.saveSettings();
  }

  private async appendSyncLog(text: string): Promise<void> {
    try {
      const adapter = this.app.vault.adapter;
      const dir = ".obsidian-aliyun-sync";
      const logPath = `${dir}/sync.log`;
      if (!(await adapter.exists(dir))) {
        await adapter.mkdir(dir);
      }
      const stat = await adapter.stat(logPath);
      if (stat && stat.size > 1024 * 1024) {
        await adapter.write(logPath, "");
      }
      await adapter.append(logPath, text);
    } catch {
      // Logging must never break sync.
    }
  }

  private registerLocalManifestWatcher(): void {
    const pendingPaths = new Set<string>();
    let timer: number | undefined;
    const flush = async () => {
      timer = undefined;
      const paths = Array.from(pendingPaths);
      pendingPaths.clear();
      if (paths.length > 0) {
        await this.local.updateManifestPaths(paths);
      }
    };
    const schedule = (path: string, oldPath?: string) => {
      if (path) {
        pendingPaths.add(path);
      }
      if (oldPath) {
        pendingPaths.add(oldPath);
      }
      const delaySeconds = Math.max(0, Number(this.settings.localManifestDebounceSeconds) || 0);
      if (delaySeconds === 0) {
        void flush();
        return;
      }
      if (timer) {
        window.clearTimeout(timer);
      }
      timer = window.setTimeout(() => void flush(), delaySeconds * 1000);
    };

    this.registerEvent(this.app.vault.on("modify", (file) => schedule(file.path)));
    this.registerEvent(this.app.vault.on("create", (file) => schedule(file.path)));
    this.registerEvent(this.app.vault.on("delete", (file) => schedule(file.path)));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => schedule(file.path, oldPath)));
    this.register(() => {
      if (timer) {
        window.clearTimeout(timer);
      }
    });
  }

  private registerCommands(): void {
    this.addCommand({
      id: "aliyun-sync-run",
      name: "同步到阿里云盘",
      callback: () => void this.runSync("manual")
    });
    this.addCommand({
      id: "aliyun-sync-push-local",
      name: "以本地为准同步到云端（不删除本地）",
      callback: () => void this.runSync("manual", { preferLocalAll: true })
    });
    this.addCommand({
      id: "aliyun-sync-rebuild-manifest",
      name: "重建云端 manifest（全量扫描）",
      callback: () => void this.runSync("manual", { rebuildManifest: true })
    });
    this.addCommand({
      id: "aliyun-sync-login",
      name: "用 refresh_token 连接阿里云盘",
      callback: () => void this.startAuth()
    });
    this.addCommand({
      id: "aliyun-sync-test-connection",
      name: "测试阿里云盘连接",
      callback: () => void this.testConnection()
    });
  }

  private registerProtocolHandler(): void {
    this.registerObsidianProtocolHandler("aliyun-sync-auth", async (params) => {
      const code = Array.isArray(params.code) ? params.code[0] : params.code;
      if (!code) {
        new Notice("阿里云盘授权回调缺少 code");
        return;
      }
      try {
        await this.remote.completeOAuth(code);
        new Notice("阿里云盘登录成功");
        this.setStatus("阿里云盘已登录");
      } catch (error) {
        new Notice(`阿里云盘登录失败: ${messageOf(error)}`);
      }
    });
  }

  private setStatus(text: string): void {
    if (this.statusEl) {
      this.statusEl.setText(text);
    }
  }

  private handleSyncProgress(progress: SyncProgress): void {
    this.setStatus(formatSyncProgress(progress));
  }
}

class AliyunSyncSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: AliyunSyncPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    new Setting(containerEl).setName("阿里云盘同步").setHeading();
    this.addSectionTitle("连接阿里云盘");

    new Setting(containerEl)
      .setName("阿里云盘 Open refresh_token")
      .setDesc("从 OpenList Token 获取工具取得。它相当于登录凭证，只保存在本地，请不要分享给别人。")
      .addText((text) =>
        text
          .setPlaceholder("粘贴 refresh_token")
          .setValue(this.plugin.settings.auth?.refreshToken ?? "")
          .onChange(async (value) => {
            const refreshToken = value.trim();
            this.plugin.settings.auth = refreshToken
              ? {
                  accessToken: "",
                  refreshToken,
                  expiresAt: 0
                }
              : undefined;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("获取 refresh_token")
      .setDesc("打开 OpenList Token 获取工具，选择“阿里云盘（OAuth2）扫码登录”，勾选使用 OpenList 提供的参数。")
      .addButton((button) =>
        button
          .setButtonText("打开工具")
          .setIcon("external-link")
          .onClick(() => window.open("https://api.oplist.org/"))
      );

    new Setting(containerEl)
      .setName("测试连接")
      .setDesc("用于确认当前 refresh_token 和云端文件夹可访问。")
      .addButton((button) =>
        button
          .setButtonText("测试")
          .setIcon("activity")
          .onClick(() => void this.plugin.testConnection())
      );

    new Setting(containerEl)
      .setName("连接阿里云盘")
      .setDesc("粘贴或更新 refresh_token 后，点击这里刷新登录状态。")
      .addButton((button) =>
        button
          .setButtonText(this.plugin.settings.auth?.accessToken ? "重新连接" : "连接")
          .setIcon("plug")
          .setCta()
          .onClick(() => void this.plugin.startAuth())
      );

    this.addSectionTitle("同步设置");

    new Setting(containerEl)
      .setName("云端同步文件夹")
      .setDesc("这是阿里云盘里的云端路径，不是本地文件夹。多台设备需要填写同一个路径。")
      .addText((text) =>
        text
          .setPlaceholder("/Apps/ObsidianSync/MyVault")
          .setValue(this.plugin.settings.remoteRootPath)
          .onChange(async (value) => {
            this.plugin.settings.remoteRootPath = value.trim() || "/Apps/ObsidianSync";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("设备名称")
      .setDesc("用于冲突文件命名和同步记录。")
      .addText((text) =>
        text
          .setValue(this.plugin.settings.deviceName)
          .onChange(async (value) => {
            this.plugin.settings.deviceName = value.trim() || "Obsidian Device";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("立即同步")
      .setDesc("会根据本地、云端和上一轮同步记录生成计划。大量删除会被拦截。")
      .addButton((button) =>
        button
          .setButtonText("同步")
          .setIcon("cloud")
          .setCta()
          .onClick(() => void this.plugin.runSync("manual"))
      );

    new Setting(containerEl)
      .setName("以本地为准同步")
      .setDesc("把本地存在的文件和文件夹上传或覆盖到云端，用于恢复云端误删。不会下载、不会删除本地文件，也不会删除云端独有文件。")
      .addButton((button) =>
        button
          .setButtonText("推送本地")
          .setIcon("upload")
          .onClick(() => void this.plugin.runSync("manual", { preferLocalAll: true }))
      );

    this.renderAdvancedSettings(containerEl);

    if (this.plugin.settings.lastSyncSummary) {
      containerEl.createEl("p", {
        text: `最近同步: ${this.plugin.settings.lastSyncSummary}`
      });
    }
  }

  private addSectionTitle(text: string): void {
    const section = new Setting(this.containerEl).setName(text).setHeading();
    section.settingEl.addClass("aliyun-sync-section-title");
  }

  private renderAdvancedSettings(containerEl: HTMLElement): void {
    new Setting(containerEl)
      .setName("进阶配置")
      .setDesc("默认值已适合大多数个人知识库。只有需要调整删除保护或自建续期接口时再展开。")
      .addButton((button) =>
        button
          .setButtonText(this.plugin.settings.advancedSettingsOpen ? "收起" : "展开")
          .setIcon(this.plugin.settings.advancedSettingsOpen ? "chevron-up" : "chevron-down")
          .onClick(async () => {
            this.plugin.settings.advancedSettingsOpen = !this.plugin.settings.advancedSettingsOpen;
            await this.plugin.saveSettings();
            this.display();
          })
      );

    if (!this.plugin.settings.advancedSettingsOpen) {
      return;
    }

    const advancedEl = containerEl.createDiv({ cls: "aliyun-sync-advanced" });

    new Setting(advancedEl)
      .setName("OpenList 续期接口")
      .setDesc("默认使用 OpenList 官方接口。若你自建了 OpenList APIPages，可以替换成自己的 /alicloud/renewapi 地址。")
      .addText((text) =>
        text
          .setPlaceholder("https://api.oplist.org/alicloud/renewapi")
          .setValue(this.plugin.settings.tokenRefreshApiUrl)
          .onChange(async (value) => {
            this.plugin.settings.tokenRefreshApiUrl = value.trim() || "https://api.oplist.org/alicloud/renewapi";
            await this.plugin.saveSettings();
          })
      );

    new Setting(advancedEl)
      .setName("OpenList 授权类型")
      .setDesc("使用 OpenList 工具扫码登录取得 token 时保持默认 alicloud_qr 即可。")
      .addText((text) =>
        text
          .setPlaceholder("alicloud_qr")
          .setValue(this.plugin.settings.tokenRefreshAppsType)
          .onChange(async (value) => {
            this.plugin.settings.tokenRefreshAppsType = value.trim() || "alicloud_qr";
            await this.plugin.saveSettings();
          })
      );

    new Setting(advancedEl)
      .setName("同步配置目录")
      .setDesc("默认关闭。开启后会同步部分配置文件，但仍会遵守忽略规则。")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.includeObsidianConfig)
          .onChange(async (value) => {
            this.plugin.settings.includeObsidianConfig = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(advancedEl)
      .setName("同步完成后弹窗")
      .setDesc("关闭后，同步完成只更新底部状态栏和最近同步记录，不打断写作。失败和登录相关提示仍会弹出。")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.showSyncCompletionNotice)
          .onChange(async (value) => {
            this.plugin.settings.showSyncCompletionNotice = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(advancedEl)
      .setName("本地索引更新延迟（秒）")
      .setDesc("检测到文件新增、修改、删除或重命名后，延迟多久更新本地 manifest 缓存。只更新本地索引，不会触发云端同步。")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.localManifestDebounceSeconds))
          .onChange(async (value) => {
            this.plugin.settings.localManifestDebounceSeconds = Math.max(0, Number(value) || 0);
            await this.plugin.saveSettings();
          })
      );

    new Setting(advancedEl)
      .setName("并行传输数量")
      .setDesc("同时上传或下载的文件数。建议保持 3；网络稳定时可试 4-5，频繁失败或限流时降到 1-2。")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.maxParallelTransfers))
          .onChange(async (value) => {
            this.plugin.settings.maxParallelTransfers = Math.min(6, Math.max(1, Number(value) || 3));
            await this.plugin.saveSettings();
          })
      );

    new Setting(advancedEl)
      .setName("首次同名文件策略")
      .setDesc("没有历史记录时，如果本地和云端有同路径但不同内容的文件，默认以较新文件为准，避免批量生成 conflict 文件。")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("prefer-newer", "以较新文件为准")
          .addOption("prefer-local", "以本地为准")
          .addOption("prefer-remote", "以云端为准")
          .addOption("keep-both", "保留两份")
          .setValue(this.plugin.settings.initialSyncConflictStrategy)
          .onChange(async (value) => {
            this.plugin.settings.initialSyncConflictStrategy = value as AliyunSyncSettings["initialSyncConflictStrategy"];
            await this.plugin.saveSettings();
          })
      );

    new Setting(advancedEl)
      .setName("启用删除同步")
      .setDesc("关闭后，本地或云端删除不会自动传播。")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.enableDeleteSync)
          .onChange(async (value) => {
            this.plugin.settings.enableDeleteSync = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(advancedEl)
      .setName("最大删除数量")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.maxDeleteCount))
          .onChange(async (value) => {
            this.plugin.settings.maxDeleteCount = Math.max(1, Number(value) || 1);
            await this.plugin.saveSettings();
          })
      );

    new Setting(advancedEl)
      .setName("最大删除比例")
      .setDesc("超过该百分比会停止同步。")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.maxDeletePercentage))
          .onChange(async (value) => {
            this.plugin.settings.maxDeletePercentage = Math.min(100, Math.max(1, Number(value) || 1));
            await this.plugin.saveSettings();
          })
      );
    new Setting(advancedEl)
      .setName("最大下载数量")
      .setDesc("已有同步记录的文件被云端批量改写时，超过这个数量会停止同步；云端新增文件不计入。")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.maxDownloadCount))
          .onChange(async (value) => {
            this.plugin.settings.maxDownloadCount = Math.max(1, Number(value) || 1);
            await this.plugin.saveSettings();
          })
      );

    new Setting(advancedEl)
      .setName("最大下载比例")
      .setDesc("已有同步记录的文件被云端批量改写时，超过这个比例会停止同步；云端新增文件不计入。")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.maxDownloadPercentage))
          .onChange(async (value) => {
            this.plugin.settings.maxDownloadPercentage = Math.min(100, Math.max(1, Number(value) || 1));
            await this.plugin.saveSettings();
          })
      );
  }
}

class SyncVerificationModal extends Modal {
  constructor(
    app: App,
    private readonly failures: VerificationFailure[],
    private readonly retry: () => void
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.titleEl.setText("云端文件校验失败");
    contentEl.createEl("p", {
      text: `本轮同步有 ${this.failures.length} 个文件未通过下载校验，已跳过写入本地，也未更新同步基准。`
    });

    const list = contentEl.createEl("ul");
    for (const failure of this.failures) {
      const item = list.createEl("li");
      item.createEl("strong", { text: failure.path });
      item.createDiv({ text: failure.message });
      if (failure.expectedHash) {
        item.createDiv({ text: `期望 hash: ${failure.expectedHash}` });
      }
      if (failure.actualHash) {
        item.createDiv({ text: `实际 hash: ${failure.actualHash}` });
      }
      if (failure.quarantinePath) {
        item.createDiv({ text: `隔离文件: ${failure.quarantinePath}` });
      }
    }

    contentEl.createEl("p", {
      text: "请检查隔离文件或云端文件后重新同步。本地原文件未被覆盖。"
    });

    new Setting(contentEl)
      .addButton((button) =>
        button.setButtonText("关闭").onClick(() => this.close())
      )
      .addButton((button) =>
        button
          .setButtonText("重新同步")
          .setCta()
          .onClick(() => {
            this.close();
            this.retry();
          })
      );
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
