import { ItemView, Notice, WorkspaceLeaf } from 'obsidian';
import type EventideCacheObserverPlugin from './main';

export const VIEW_TYPE_EVENTIDE_CACHE_OBSERVER = 'eventide-cache-observer-dashboard';

interface Summary {
  requests: number;
  requestsWithCacheUsage: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  promptTokens: number;
  completionTokens: number;
  hitRate: number | null;
  truncatedRequests?: number;
}

interface FirstDiff {
  section?: string;
  index?: number;
  label?: string;
  current?: { role?: string; label?: string; chars?: number };
  previous?: { role?: string; label?: string; chars?: number };
}

interface Comparison {
  kind?: string;
  firstDiff?: FirstDiff | null;
}

interface RequestRecord {
  id: string;
  startedAt: string;
  model: string | null;
  status: number | null;
  ok: boolean;
  aborted: boolean;
  error: string | null;
  hasCacheUsage: boolean;
  cacheHitTokens: number | null;
  cacheMissTokens: number | null;
  hitRate: number | null;
  durationMs: number | null;
  finishReason?: string | null;
  reasoningTokens?: number | null;
  truncated?: boolean;
  comparison?: Comparison;
}

interface GatewayReport {
  generatedAt: string;
  gateway: {
    endpoint: string;
    upstreamBaseUrl?: string;
    storedRequests?: number;
    historyLimit?: number;
    cacheSafeBudget?: boolean;
    upstreamKey?: { configured?: boolean | null; source?: string | null };
  };
  summary: Summary;
  groups: Record<string, Summary>;
  divergenceLabels: Record<string, number>;
  recent: RequestRecord[];
}

const GROUP_ORDER = ['steadyPrefix', 'coldStart', 'prefixChurn', 'configChange', 'other'];
const GROUP_LABELS: Record<string, string> = {
  steadyPrefix: 'Steady append',
  coldStart: 'First request / cold start',
  prefixChurn: 'Prefix rewritten',
  configChange: 'Model / tools changed',
  other: 'Other',
};
const KIND_LABELS: Record<string, string> = {
  baseline: 'First request / new conversation',
  append: 'Conversation appended',
  same: 'Identical resend',
  'history-rewritten': 'History rewritten',
  shortened: 'History shortened',
  'model-changed': 'Model changed',
  'tools-changed': 'Tool schema changed',
};

function formatNumber(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : value.toLocaleString();
}

function formatRate(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : `${(value * 100).toFixed(1)}%`;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString(undefined, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function firstDiffText(comparison: Comparison | undefined): string | null {
  const diff = comparison?.firstDiff;
  if (!diff) return null;
  if (diff.section === 'messages') {
    return `#${(diff.index ?? 0) + 1} ${diff.current?.label ?? diff.label ?? 'message'}`;
  }
  if (diff.section === 'tail') return `Added #${(diff.index ?? 0) + 1} ${diff.label ?? ''}`.trim();
  if (diff.section === 'history-end') return `Shortened at #${(diff.index ?? 0) + 1} ${diff.label ?? ''}`.trim();
  if (diff.section === 'tools') return 'Tool schema';
  if (diff.section === 'model') return 'Model';
  return diff.label ?? null;
}

export class EventideCacheDashboardView extends ItemView {
  private readonly plugin: EventideCacheObserverPlugin;
  private report: GatewayReport | null = null;
  private loading = false;

  constructor(leaf: WorkspaceLeaf, plugin: EventideCacheObserverPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.navigation = false;
  }

  getViewType(): string {
    return VIEW_TYPE_EVENTIDE_CACHE_OBSERVER;
  }

  getDisplayText(): string {
    return 'Eventide cache observer';
  }

  getIcon(): string {
    return 'gauge';
  }

  async onOpen(): Promise<void> {
    this.contentEl.addClass('ecg-view');
    this.render();
    await this.refresh();
    this.registerInterval(
      window.setInterval(() => {
        if (!this.loading) void this.refresh();
      }, 3000),
    );
  }

  async onClose(): Promise<void> {
    this.contentEl.empty();
  }

  async refresh(): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    try {
      this.report = (await this.plugin.getReport(50)) as GatewayReport | null;
      this.render();
    } finally {
      this.loading = false;
    }
  }

  private button(
    parent: HTMLElement,
    label: string,
    variant: 'primary' | 'default' | 'warning',
    callback: () => void,
  ): HTMLButtonElement {
    const button = parent.createEl('button', { text: label, cls: 'ecg-button' });
    if (variant === 'primary') button.addClass('mod-cta');
    if (variant === 'warning') button.addClass('mod-warning');
    button.addEventListener('click', callback);
    return button;
  }

  private render(): void {
    const root = this.contentEl;
    root.empty();
    root.addClass('ecg-view');

    const header = root.createDiv({ cls: 'ecg-header' });
    const heading = header.createDiv();
    heading.createEl('h2', { text: 'Eventide cache observer' });
    heading.createEl('p', {
      cls: 'ecg-muted ecg-small',
      text: 'Context-cache telemetry for Eventide Quill and DeepSeek. Only metadata is stored.',
    });
    const actions = header.createDiv({ cls: 'ecg-actions' });
    this.button(actions, 'Refresh', 'default', () => void this.refresh());
    this.button(actions, 'Reset statistics', 'warning', () => void this.resetStats());

    const status = this.plugin.getStatus();
    if (!status.running) {
      const stopped = root.createDiv({ cls: 'ecg-callout ecg-callout--warning' });
      stopped.createEl('strong', { text: 'Gateway stopped' });
      stopped.createEl('p', {
        cls: 'ecg-small',
        text: status.error
          ? `The local gateway is not listening: ${status.error}`
          : 'Start the local gateway before sending Eventide requests through it.',
      });
      this.button(stopped, 'Start gateway', 'primary', () => void this.startGateway());
      return;
    }

    const report = this.report;
    if (!report) {
      root.createDiv({ cls: 'ecg-muted', text: 'Loading cache telemetry…' });
      return;
    }

    const connection = root.createDiv({ cls: 'ecg-grid ecg-grid--two' });
    const endpointCard = connection.createDiv({ cls: 'ecg-card' });
    endpointCard.createEl('h3', { text: 'Connect Eventide Quill' });
    endpointCard.createEl('p', {
      cls: 'ecg-muted ecg-small',
      text: 'Use an OpenAI-compatible provider with this endpoint and the gateway API key. Keep the real DeepSeek key here, never in Eventide.',
    });
    const endpointRow = endpointCard.createDiv({ cls: 'ecg-copy-row' });
    endpointRow.createEl('code', { cls: 'ecg-code ecg-grow', text: status.endpoint });
    this.button(endpointRow, 'Copy endpoint', 'default', () => {
      void this.plugin.copyText(status.endpoint, 'Gateway endpoint copied.');
    });
    const keyRow = endpointCard.createDiv({ cls: 'ecg-copy-row' });
    keyRow.createSpan({ cls: 'ecg-muted ecg-small ecg-grow', text: 'Gateway API key is stored in secret storage.' });
    this.button(keyRow, 'Copy API key', 'default', () => {
      void this.plugin.copyText(this.plugin.getGatewayToken(), 'Gateway API key copied.');
    });

    const upstreamKeyConfigured = report.gateway.upstreamKey?.configured === true;
    const credentialCard = connection.createDiv({ cls: 'ecg-card' });
    credentialCard.createEl('h3', { text: 'DeepSeek credential' });
    credentialCard.createEl('span', {
      cls: `ecg-pill ${upstreamKeyConfigured ? 'ecg-pill--good' : 'ecg-pill--warning'}`,
      text: upstreamKeyConfigured ? 'Configured' : 'Not configured',
    });
    credentialCard.createEl('p', {
      cls: 'ecg-muted ecg-small',
      text: upstreamKeyConfigured
        ? 'The gateway reads this key from Obsidian’s secret storage for each upstream request.'
        : 'Open Settings → Community plugins → Eventide Cache Observer and save a DeepSeek API key before chatting.',
    });

    const stats = root.createDiv({ cls: 'ecg-stats' });
    this.renderStat(stats, 'Overall hit rate', formatRate(report.summary.hitRate), 'hit ÷ (hit + miss)');
    this.renderStat(stats, 'Cache hit tokens', formatNumber(report.summary.cacheHitTokens), 'From DeepSeek usage');
    this.renderStat(stats, 'Cache miss tokens', formatNumber(report.summary.cacheMissTokens), 'Lower is better');
    this.renderStat(
      stats,
      'Requests',
      formatNumber(report.summary.requests),
      `${formatNumber(report.summary.requestsWithCacheUsage)} with cache usage`,
    );

    if ((report.summary.truncatedRequests ?? 0) > 0) {
      const truncated = root.createDiv({ cls: 'ecg-callout ecg-callout--warning' });
      truncated.createEl('strong', { text: 'Output limit reached' });
      truncated.createEl('p', {
        cls: 'ecg-small',
        text: `${formatNumber(report.summary.truncatedRequests)} response(s) ended with finish_reason=length. Reasoning tokens count toward max_tokens; raise Eventide Quill’s Co-writer max output tokens and the provider’s max output tokens.`,
      });
    }

    const groupsSection = root.createDiv({ cls: 'ecg-section' });
    groupsSection.createEl('h3', { text: 'Prefix groups' });
    const groupList = groupsSection.createDiv({ cls: 'ecg-group-list' });
    for (const name of GROUP_ORDER) {
      const group = report.groups[name] ?? {
        requests: 0,
        requestsWithCacheUsage: 0,
        cacheHitTokens: 0,
        cacheMissTokens: 0,
        promptTokens: 0,
        completionTokens: 0,
        hitRate: null,
      };
      this.renderGroup(groupList, name, group);
    }
    groupsSection.createEl('p', {
      cls: 'ecg-muted ecg-small',
      text: 'Steady append is the group to watch. Cold starts and post-compaction rewrites are expected misses, not optimization wins.',
    });

    const insight = root.createDiv({ cls: 'ecg-grid ecg-grid--two' });
    const divergence = insight.createDiv({ cls: 'ecg-card' });
    divergence.createEl('h3', { text: 'What changes first when history is rewritten?' });
    const entries = Object.entries(report.divergenceLabels).sort((a, b) => b[1] - a[1]);
    if (entries.length === 0) {
      divergence.createEl('p', {
        cls: 'ecg-muted ecg-small',
        text: 'No rewritten-history requests with a labelled divergence yet.',
      });
    } else {
      const chips = divergence.createDiv({ cls: 'ecg-chips' });
      for (const [label, count] of entries) {
        const chip = chips.createSpan({ cls: 'ecg-chip' });
        chip.createEl('code', { text: label });
        chip.createEl('strong', { text: formatNumber(count) });
      }
    }
    const windowCard = insight.createDiv({ cls: 'ecg-card' });
    windowCard.createEl('h3', { text: 'Current window' });
    windowCard.createEl('p', {
      cls: 'ecg-muted ecg-small',
      text: `${formatNumber(report.gateway.storedRequests)} request records retained. The report shows the latest ${formatNumber(report.recent.length)}. Upstream: ${report.gateway.upstreamBaseUrl ?? '—'}. Cache-safe budget message: ${report.gateway.cacheSafeBudget ? 'on' : 'off'}.`,
    });
    const limitRow = windowCard.createDiv({ cls: 'ecg-limit-row' });
    limitRow.createSpan({ cls: 'ecg-small ecg-muted', text: 'History limit' });
    const limitInput = limitRow.createEl('input', { cls: 'ecg-limit-input' });
    limitInput.type = 'number';
    limitInput.min = '10';
    limitInput.max = '5000';
    limitInput.value = String(report.gateway.historyLimit ?? 500);
    limitInput.setAttribute('aria-label', 'History limit');
    limitInput.setAttribute('title', 'Number of request metadata records to retain (10–5000)');
    const limitButton = limitRow.createEl('button', { cls: 'ecg-button', text: 'Apply' });
    limitButton.addEventListener('click', () => {
      void this.applyHistoryLimit(limitInput.value);
    });
    limitRow.createSpan({ cls: 'ecg-small ecg-muted', text: 'Oldest records trimmed immediately.' });
    windowCard.createSpan({ cls: 'ecg-pill', text: 'Metadata only · no prompt or response text' });

    const recentSection = root.createDiv({ cls: 'ecg-section' });
    recentSection.createEl('h3', { text: 'Recent requests' });
    if (report.recent.length === 0) {
      recentSection.createEl('p', {
        cls: 'ecg-muted ecg-small',
        text: 'No chat requests captured yet. Switch Eventide’s endpoint to the gateway and send a message.',
      });
    } else {
      const list = recentSection.createDiv({ cls: 'ecg-request-list' });
      for (const item of report.recent) this.renderRequest(list, item);
    }

    root.createEl('p', {
      cls: 'ecg-muted ecg-small',
      text: `Every 3 seconds · updated ${formatTime(report.generatedAt)} · cache statistics come from DeepSeek usage. Caching is best effort; a first miss is normal.`,
    });
  }

  private renderStat(parent: HTMLElement, label: string, value: string, sub: string): void {
    const card = parent.createDiv({ cls: 'ecg-card ecg-stat' });
    card.createDiv({ cls: 'ecg-stat__label', text: label });
    card.createDiv({ cls: 'ecg-stat__value', text: value });
    card.createDiv({ cls: 'ecg-stat__sub', text: sub });
  }

  private renderGroup(parent: HTMLElement, name: string, group: Summary): void {
    const row = parent.createDiv({ cls: 'ecg-group-row' });
    row.createDiv({ cls: 'ecg-group-label', text: GROUP_LABELS[name] ?? name });
    const track = row.createDiv({ cls: `ecg-bar-track ecg-group-${name}` });
    const fill = track.createDiv({ cls: 'ecg-bar-fill' });
    const rate = group.hitRate ?? 0;
    fill.style.width = `${Math.max(0, Math.min(1, rate)) * 100}%`;
    row.createDiv({
      cls: 'ecg-group-value',
      text: group.requests > 0 ? `${formatRate(group.hitRate)} · ${formatNumber(group.requests)} req` : '—',
    });
  }

  private renderRequest(parent: HTMLElement, item: RequestRecord): void {
    const card = parent.createDiv({ cls: 'ecg-request' });
    const top = card.createDiv({ cls: 'ecg-request-top' });
    top.createSpan({ cls: 'ecg-request-time', text: formatTime(item.startedAt) });
    top.createSpan({
      cls: `ecg-pill ${item.ok ? 'ecg-pill--good' : item.aborted ? 'ecg-pill--warning' : 'ecg-pill--bad'}`,
      text: item.aborted ? 'Cancelled' : item.ok ? String(item.status ?? 'OK') : item.error ?? String(item.status ?? 'Failed'),
    });
    if (item.finishReason === 'length' || item.truncated) {
      top.createSpan({ cls: 'ecg-pill ecg-pill--warning', text: 'Output limit reached' });
    }
    top.createSpan({ cls: 'ecg-request-model', text: item.model ?? '—' });

    const metrics = card.createDiv({ cls: 'ecg-request-metrics' });
    metrics.createSpan({
      text: item.hasCacheUsage
        ? `Hit ${formatNumber(item.cacheHitTokens)} · Miss ${formatNumber(item.cacheMissTokens)}`
        : 'No cache usage',
    });
    metrics.createSpan({ text: formatRate(item.hitRate) });
    metrics.createSpan({ text: KIND_LABELS[item.comparison?.kind ?? ''] ?? item.comparison?.kind ?? 'Unknown' });
    if (item.reasoningTokens !== null && item.reasoningTokens !== undefined) {
      metrics.createSpan({ text: `Reasoning ${formatNumber(item.reasoningTokens)} tokens` });
    }
    if (item.finishReason) metrics.createSpan({ text: `finish: ${item.finishReason}` });
    const diff = firstDiffText(item.comparison);
    if (diff) metrics.createSpan({ cls: 'ecg-request-diff', text: `First change: ${diff}` });
  }

  private async startGateway(): Promise<void> {
    await this.plugin.startGateway();
    await this.refresh();
  }

  private async resetStats(): Promise<void> {
    await this.plugin.resetStats();
    await this.refresh();
    new Notice('Eventide Cache Observer statistics cleared.');
  }

  private async applyHistoryLimit(raw: string): Promise<void> {
    const limit = Number(raw);
    if (!Number.isInteger(limit) || limit < 10 || limit > 5000) {
      new Notice('History limit must be a whole number from 10 to 5000.');
      return;
    }
    try {
      const applied = await this.plugin.setHistoryLimit(limit);
      new Notice(`History limit set to ${applied}. Oldest records were trimmed if needed.`);
      await this.refresh();
    } catch (error) {
      new Notice(`Could not update the history limit: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
