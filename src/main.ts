import { randomBytes } from 'node:crypto';
import { FileSystemAdapter, Notice, Plugin, WorkspaceLeaf } from 'obsidian';
import { EventideCacheGateway } from './core/gateway.js';
import {
  DEFAULT_SETTINGS,
  EventideCacheSettingTab,
  type EventideCacheObserverSettings,
} from './settings';
import {
  EventideCacheDashboardView,
  VIEW_TYPE_EVENTIDE_CACHE_OBSERVER,
} from './view';

const DEEPSEEK_KEY_SECRET_ID = 'eventide-cache-observer-deepseek-api-key';
const GATEWAY_TOKEN_SECRET_ID = 'eventide-cache-observer-gateway-token';

const INFO_PAGE = [
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Eventide Cache Observer</title></head>',
  '<body style="font-family:system-ui,sans-serif;padding:2rem"><h1>Eventide Cache Observer</h1>',
  '<p>This loopback gateway belongs to the Eventide Cache Observer plugin for Obsidian.</p>',
  '<p>Open the plugin settings or the “Eventide cache observer” dashboard inside Obsidian.</p></body></html>',
].join('');

interface GatewayStatus {
  running: boolean;
  error: string | null;
  endpoint: string;
}

export default class EventideCacheObserverPlugin extends Plugin {
  settings!: EventideCacheObserverSettings;
  private gateway: EventideCacheGateway | null = null;
  private lastError: string | null = null;
  private fallbackToken: string | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();

    try {
      this.getGatewayToken();
    } catch (error) {
      this.lastError = this.messageOf(error);
      new Notice(`Eventide Cache Observer could not access secret storage: ${this.lastError}`, 8000);
    }

    this.registerView(
      VIEW_TYPE_EVENTIDE_CACHE_OBSERVER,
      (leaf) => new EventideCacheDashboardView(leaf, this),
    );
    this.addSettingTab(new EventideCacheSettingTab(this));

    this.addRibbonIcon('gauge', 'Open Eventide cache dashboard', () => {
      void this.activateView();
    });

    this.addCommand({
      id: 'open-dashboard',
      name: 'Open cache dashboard',
      callback: () => {
        void this.activateView();
      },
    });
    this.addCommand({
      id: 'copy-gateway-endpoint',
      name: 'Copy gateway endpoint',
      callback: () => {
        void this.copyText(this.getEndpoint(), 'Gateway endpoint copied.');
      },
    });
    this.addCommand({
      id: 'copy-gateway-api-key',
      name: 'Copy gateway API key',
      callback: () => {
        void this.copyText(this.getGatewayToken(), 'Gateway API key copied.');
      },
    });
    this.addCommand({
      id: 'restart-gateway',
      name: 'Restart local gateway',
      callback: () => {
        void this.restartGateway();
      },
    });

    if (this.settings.autoStart) await this.startGateway();
  }

  onunload(): void {
    const gateway = this.gateway;
    this.gateway = null;
    if (gateway) void gateway.close();
  }

  async loadSettings(): Promise<void> {
    const loaded = (await this.loadData()) as Partial<EventideCacheObserverSettings> | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded ?? {});
    if (!Number.isInteger(this.settings.port) || this.settings.port < 1 || this.settings.port > 65535) {
      this.settings.port = DEFAULT_SETTINGS.port;
    }
    if (
      !Number.isInteger(this.settings.historyLimit) ||
      this.settings.historyLimit < 10 ||
      this.settings.historyLimit > 5000
    ) {
      this.settings.historyLimit = DEFAULT_SETTINGS.historyLimit;
    }
    if (typeof this.settings.upstreamBaseUrl !== 'string' || this.settings.upstreamBaseUrl.length === 0) {
      this.settings.upstreamBaseUrl = DEFAULT_SETTINGS.upstreamBaseUrl;
    }
  }

  async saveNewSettings(patch: Partial<EventideCacheObserverSettings>): Promise<void> {
    this.settings = { ...this.settings, ...patch };
    await this.saveData(this.settings);
    this.refreshViews();
  }

  async setHistoryLimit(limit: number): Promise<number> {
    if (!Number.isInteger(limit) || limit < 10 || limit > 5000) {
      throw new Error('History limit must be an integer between 10 and 5000.');
    }
    this.settings.historyLimit = limit;
    await this.saveData(this.settings);
    if (this.gateway) await this.gateway.setHistoryLimit(limit);
    this.refreshViews();
    return limit;
  }

  getGatewayToken(): string {
    try {
      const saved = this.app.secretStorage.getSecret(GATEWAY_TOKEN_SECRET_ID);
      if (saved && saved.length >= 24) return saved;
      const token = randomBytes(24).toString('base64url');
      this.app.secretStorage.setSecret(GATEWAY_TOKEN_SECRET_ID, token);
      return token;
    } catch (error) {
      console.warn('[Eventide Cache Observer] secret storage unavailable for the gateway token:', this.messageOf(error));
      if (!this.fallbackToken) this.fallbackToken = randomBytes(24).toString('base64url');
      return this.fallbackToken;
    }
  }

  getDeepSeekKeySource(): string | null {
    try {
      const secret = this.app.secretStorage.getSecret(DEEPSEEK_KEY_SECRET_ID);
      if (secret && secret.trim().length > 0) return 'Obsidian secret storage';
    } catch (error) {
      console.warn('[Eventide Cache Observer] could not read DeepSeek key from secret storage:', this.messageOf(error));
    }
    const ambient = process.env.DEEPSEEK_API_KEY;
    return typeof ambient === 'string' && ambient.trim().length > 0 ? 'DEEPSEEK_API_KEY environment variable' : null;
  }

  getDeepSeekApiKey(): string | undefined {
    try {
      const secret = this.app.secretStorage.getSecret(DEEPSEEK_KEY_SECRET_ID);
      if (secret && secret.trim().length > 0) return secret.trim();
    } catch {
      // The environment fallback below is still usable if SecretStorage fails.
    }
    const ambient = process.env.DEEPSEEK_API_KEY;
    return typeof ambient === 'string' && ambient.trim().length > 0 ? ambient.trim() : undefined;
  }

  isDeepSeekKeyConfigured(): boolean {
    return this.getDeepSeekApiKey() !== undefined;
  }

  async setDeepSeekKey(value: string): Promise<void> {
    const key = value.trim();
    if (key.length < 8 || key.length > 512 || !/^[\x21-\x7E]+$/.test(key)) {
      throw new Error('The key must be 8–512 printable characters with no whitespace.');
    }
    this.app.secretStorage.setSecret(DEEPSEEK_KEY_SECRET_ID, key);
    this.refreshViews();
  }

  async clearDeepSeekKey(): Promise<void> {
    this.app.secretStorage.setSecret(DEEPSEEK_KEY_SECRET_ID, '');
    this.refreshViews();
  }

  getEndpoint(): string {
    return this.gateway?.apiBaseUrl ?? `http://127.0.0.1:${this.settings.port}/v1`;
  }

  getStatus(): GatewayStatus {
    return {
      running: this.gateway !== null,
      error: this.lastError,
      endpoint: this.getEndpoint(),
    };
  }

  async getReport(limit = 50): Promise<unknown> {
    return this.gateway ? this.gateway.report(limit) : null;
  }

  async startGateway(): Promise<void> {
    if (this.gateway) await this.stopGateway();
    this.lastError = null;

    try {
      const gateway = new EventideCacheGateway({
        port: this.settings.port,
        token: this.getGatewayToken(),
        upstreamBaseUrl: this.settings.upstreamBaseUrl,
        upstreamApiKeyEnv: 'Obsidian secret storage',
        upstreamAuth: 'bearer',
        getUpstreamApiKey: async () => this.getDeepSeekApiKey(),
        describeUpstreamKey: async () => {
          const configured = this.isDeepSeekKeyConfigured();
          return {
            configured,
            source: configured ? this.getDeepSeekKeySource() : null,
            writable: true,
          };
        },
        historyFile: this.resolveHistoryFile(),
        historyLimit: this.settings.historyLimit,
        cacheSafeBudget: this.settings.cacheSafeBudget === true,
        requestTimeoutMs: 600_000,
        dashboardHtml: INFO_PAGE,
        version: this.manifest.version,
        logger: console,
      });
      await gateway.start();
      this.gateway = gateway;
      console.info(`[Eventide Cache Observer] gateway listening on ${gateway.apiBaseUrl}`);
    } catch (error) {
      this.lastError = this.messageOf(error);
      console.error('[Eventide Cache Observer] gateway failed to start:', this.lastError);
      new Notice(`Eventide Cache Observer could not start the gateway: ${this.lastError}`, 8000);
    }
    this.refreshViews();
  }

  async stopGateway(): Promise<void> {
    const gateway = this.gateway;
    if (!gateway) return;
    this.gateway = null;
    try {
      await gateway.close();
    } catch (error) {
      console.warn('[Eventide Cache Observer] gateway close failed:', this.messageOf(error));
    }
    this.refreshViews();
  }

  async restartGateway(): Promise<void> {
    await this.stopGateway();
    await this.startGateway();
  }

  async resetStats(): Promise<void> {
    if (!this.gateway) return;
    await this.gateway.resetHistory();
    this.refreshViews();
  }

  async activateView(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_EVENTIDE_CACHE_OBSERVER)[0];
    let leaf: WorkspaceLeaf | null = existing ?? null;
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false);
      if (!leaf) leaf = this.app.workspace.getLeaf('tab');
      await leaf.setViewState({ type: VIEW_TYPE_EVENTIDE_CACHE_OBSERVER, active: true });
    }
    await this.app.workspace.revealLeaf(leaf);
  }

  async copyText(text: string, successMessage = 'Copied.'): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      new Notice(successMessage);
    } catch (error) {
      new Notice(`Could not copy to the clipboard: ${this.messageOf(error)}`);
    }
  }

  private refreshViews(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_EVENTIDE_CACHE_OBSERVER)) {
      if (leaf.view instanceof EventideCacheDashboardView) void leaf.view.refresh();
    }
  }

  private resolveHistoryFile(): string | null {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) return null;
    const relativeDir = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
    return adapter.getFullPath(`${relativeDir}/history.json`);
  }

  private messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
