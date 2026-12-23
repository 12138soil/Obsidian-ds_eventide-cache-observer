import { Notice, PluginSettingTab, Setting } from 'obsidian';
import type EventideCacheObserverPlugin from './main';

export interface EventideCacheObserverSettings {
  port: number;
  upstreamBaseUrl: string;
  historyLimit: number;
  autoStart: boolean;
  cacheSafeBudget: boolean;
}

export const DEFAULT_SETTINGS: EventideCacheObserverSettings = {
  port: 17321,
  upstreamBaseUrl: 'https://api.deepseek.com',
  historyLimit: 500,
  autoStart: true,
  cacheSafeBudget: false,
};

export class EventideCacheSettingTab extends PluginSettingTab {
  plugin: EventideCacheObserverPlugin;

  constructor(plugin: EventideCacheObserverPlugin) {
    super(plugin.app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl('h2', { text: 'Eventide Cache Observer' });
    containerEl.createEl('p', {
      cls: 'setting-item-description',
      text: 'Runs a local OpenAI-compatible gateway that measures DeepSeek context-cache hits for Eventide Quill. It observes and forwards requests; it never edits prompts.',
    });

    this.renderStatus(containerEl);
    this.renderConnection(containerEl);
    this.renderDeepSeekKey(containerEl);

    new Setting(containerEl).setName('Network').setHeading();

    new Setting(containerEl)
      .setName('Port')
      .setDesc('Loopback port for the gateway. Restart the gateway after changing it, then update the Eventide endpoint.')
      .addText((text) => {
        text.inputEl.type = 'number';
        text.inputEl.min = '1';
        text.inputEl.max = '65535';
        text.setValue(String(this.plugin.settings.port));
        text.onChange(async (value) => {
          const port = Number(value);
          if (Number.isInteger(port) && port >= 1 && port <= 65535) {
            await this.plugin.saveNewSettings({ port });
          }
        });
      });

    new Setting(containerEl)
      .setName('Upstream base URL')
      .setDesc('The gateway forwards to this DeepSeek-compatible API base. Restart the gateway after changing it.')
      .addText((text) => {
        text.setPlaceholder('https://api.deepseek.com');
        text.setValue(this.plugin.settings.upstreamBaseUrl);
        text.onChange(async (value) => {
          const trimmed = value.trim();
          if (trimmed.length > 0) await this.plugin.saveNewSettings({ upstreamBaseUrl: trimmed });
        });
      });

    let pendingHistoryLimit = String(this.plugin.settings.historyLimit);
    const applyHistoryLimit = async (raw: string): Promise<void> => {
      const limit = Number(raw);
      if (!Number.isInteger(limit) || limit < 10 || limit > 5000) {
        new Notice('History limit must be a whole number from 10 to 5000.');
        return;
      }
      try {
        const applied = await this.plugin.setHistoryLimit(limit);
        new Notice(`History limit set to ${applied}. Older records were trimmed if needed.`);
        this.display();
      } catch (error) {
        new Notice(`Could not update the history limit: ${this.messageOf(error)}`);
      }
    };

    new Setting(containerEl)
      .setName('History limit')
      .setDesc('How many recent request metadata records to retain (10–5000). Apply now trims the oldest records immediately. Only metadata is stored.')
      .addText((text) => {
        text.inputEl.type = 'number';
        text.inputEl.min = '10';
        text.inputEl.max = '5000';
        text.setValue(String(this.plugin.settings.historyLimit));
        text.onChange((value) => {
          pendingHistoryLimit = value;
        });
        text.inputEl.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            void applyHistoryLimit(pendingHistoryLimit);
          }
        });
      })
      .addButton((button) => {
        button.setButtonText('Apply');
        button.setCta();
        button.onClick(() => {
          void applyHistoryLimit(pendingHistoryLimit);
        });
      });

    new Setting(containerEl)
      .setName('Start with Obsidian')
      .setDesc('Automatically start the loopback gateway when this plugin loads.')
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.autoStart);
        toggle.onChange(async (value) => {
          await this.plugin.saveNewSettings({ autoStart: value });
        });
      });

    new Setting(containerEl)
      .setName('Cache-safe budget message (experimental)')
      .setDesc(
        'Replace Eventide’s per-turn numeric “Context budget:” system message with a constant instruction before forwarding. This removes a known changing prefix while leaving the local Eventide transcript untouched. It changes model-visible prompt content; restart the gateway after changing it.',
      )
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.cacheSafeBudget === true);
        toggle.onChange(async (value) => {
          await this.plugin.saveNewSettings({ cacheSafeBudget: value });
        });
      });

    new Setting(containerEl).setName('Data').setHeading();

    new Setting(containerEl)
      .setName('Reset cache statistics')
      .setDesc('Clear the stored request metadata for this vault. Settings and the DeepSeek key are untouched.')
      .addButton((button) => {
        button.setButtonText('Reset statistics');
        button.setWarning();
        button.onClick(async () => {
          await this.plugin.resetStats();
          new Notice('Eventide Cache Observer statistics cleared.');
          this.display();
        });
      });
  }

  private renderStatus(containerEl: HTMLElement): void {
    const status = this.plugin.getStatus();
    const setting = new Setting(containerEl)
      .setName('Gateway status')
      .setDesc(
        status.running
          ? `Listening on ${status.endpoint}`
          : status.error
            ? `Stopped: ${status.error}`
            : 'Stopped. Start it before sending Eventide requests through the gateway.',
      );
    setting.addButton((button) => {
      button.setButtonText(status.running ? 'Restart' : 'Start gateway');
      button.setCta();
      button.onClick(async () => {
        await this.plugin.restartGateway();
        this.display();
      });
    });
    if (status.running) {
      setting.addButton((button) => {
        button.setButtonText('Stop');
        button.onClick(async () => {
          await this.plugin.stopGateway();
          this.display();
        });
      });
    }
  }

  private renderConnection(containerEl: HTMLElement): void {
    new Setting(containerEl).setName('Connect Eventide Quill').setHeading();
    const endpoint = this.plugin.getEndpoint();
    const token = this.plugin.getGatewayToken();

    const box = containerEl.createDiv({ cls: 'ecg-settings-connection' });
    box.createDiv({ cls: 'ecg-settings-row' }).createSpan({
      cls: 'ecg-settings-label',
      text: 'Endpoint',
    });
    box.createEl('code', { text: endpoint });
    const endpointButton = box.createEl('button', { text: 'Copy endpoint' });
    endpointButton.addEventListener('click', () => {
      void this.plugin.copyText(endpoint, 'Gateway endpoint copied.');
    });

    box.createDiv({ cls: 'ecg-settings-row' }).createSpan({
      cls: 'ecg-settings-label',
      text: 'API key',
    });
    box.createEl('code', { text: token, cls: 'ecg-settings-token' });
    const tokenButton = box.createEl('button', { text: 'Copy API key' });
    tokenButton.addEventListener('click', () => {
      void this.plugin.copyText(token, 'Gateway API key copied.');
    });

    containerEl.createEl('p', {
      cls: 'setting-item-description',
      text: 'In Eventide Quill add an OpenAI-compatible provider with this endpoint and API key, using a model ID returned by GET /v1/models (for example deepseek-flash). Do not put your real DeepSeek key in Eventide; it belongs only in this plugin.',
    });
  }

  private renderDeepSeekKey(containerEl: HTMLElement): void {
    let pendingKey = '';
    const configured = this.plugin.isDeepSeekKeyConfigured();
    const source = this.plugin.getDeepSeekKeySource();

    new Setting(containerEl).setName('DeepSeek API key').setHeading();
    const setting = new Setting(containerEl)
      .setName('Upstream credential')
      .setDesc(
        configured
          ? `Configured via ${source ?? 'a configured source'}. Enter a new key to replace it.`
          : 'Not configured. Enter a DeepSeek API key to start forwarding Eventide requests.',
      )
      .addText((text) => {
        text.inputEl.type = 'password';
        text.inputEl.autocomplete = 'off';
        text.inputEl.spellcheck = false;
        text.setPlaceholder(configured ? 'Configured — enter to replace' : 'sk-…');
        text.onChange((value) => {
          pendingKey = value;
        });
      })
      .addButton((button) => {
        button.setButtonText('Save key');
        button.setCta();
        button.onClick(async () => {
          if (pendingKey.trim().length === 0) {
            new Notice('Enter a DeepSeek API key first.');
            return;
          }
          try {
            await this.plugin.setDeepSeekKey(pendingKey);
            new Notice('DeepSeek API key saved in Obsidian’s secret storage.');
            this.display();
          } catch (error) {
            new Notice(`Could not save the DeepSeek key: ${this.messageOf(error)}`);
          }
        });
      })
      .addButton((button) => {
        button.setButtonText('Clear');
        button.setWarning();
        button.onClick(async () => {
          if (source === 'environment') {
            new Notice('The key comes from DEEPSEEK_API_KEY in the environment. Unset that variable to remove it.');
            return;
          }
          await this.plugin.clearDeepSeekKey();
          new Notice('Stored DeepSeek API key cleared.');
          this.display();
        });
      });

    setting.settingEl.addClass('ecg-settings-key');
    containerEl.createEl('p', {
      cls: 'setting-item-description',
      text: 'Stored through Obsidian’s SecretStorage (not in data.json). The gateway reads it for each upstream request. If unset, it falls back to the DEEPSEEK_API_KEY environment variable.',
    });
  }

  private messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
