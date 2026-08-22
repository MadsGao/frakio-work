export type BrowserGuest = HTMLElement & {
  canGoBack: () => boolean;
  canGoForward: () => boolean;
  capturePage: () => Promise<{ toDataURL: () => string }>;
  executeJavaScript: <T = unknown>(code: string, userGesture?: boolean) => Promise<T>;
  getTitle: () => string;
  getURL: () => string;
  getUserAgent: () => string;
  getWebContentsId: () => number;
  goBack: () => void;
  goForward: () => void;
  isLoading: () => boolean;
  loadURL: (url: string) => Promise<void>;
  reload: () => void;
  send: (channel: string, ...args: unknown[]) => void;
  sendInputEvent: (event: Record<string, unknown>) => void;
  setUserAgent: (userAgent: string) => void;
  stop: () => void;
};

export type BrowserTabStatus = 'idle' | 'loading' | 'agent' | 'waiting_user' | 'completed' | 'failed';
export type BrowserTabSnapshot = { id: string; taskSpaceId: string; title: string; url: string; status: BrowserTabStatus; active: boolean };
export type BrowserTaskSpaceSnapshot = { id: string; threadId: string; runId: string; owner: 'agent' | 'user'; status: BrowserTabStatus; activeTabId: string; tabs: BrowserTabSnapshot[] };
export type BrowserWebviewEntry = { id: string; taskSpaceId: string; wrapper: HTMLDivElement; webview: BrowserGuest; title: string; url: string; status: BrowserTabStatus; documentVersion: number };

type BrowserTaskSpace = Omit<BrowserTaskSpaceSnapshot, 'tabs'>;
type TaskSpaceInput = { id?: string; threadId?: string; runId?: string; owner?: 'agent' | 'user'; status?: BrowserTabStatus };

const BROWSER_PARTITION = 'persist:frakio-browser';
const PARKING_ID = 'frakio-browser-parking';
const DEFAULT_TASK_SPACE_ID = 'browser-manual';

function initialTaskSpace(id = DEFAULT_TASK_SPACE_ID, input: TaskSpaceInput = {}): BrowserTaskSpace {
  return {
    id,
    threadId: String(input.threadId || ''),
    runId: String(input.runId || ''),
    owner: input.owner || 'user',
    status: input.status || 'idle',
    activeTabId: '',
  };
}

class BrowserWebviewPool {
  private tabs = new Map<string, BrowserWebviewEntry>();
  private taskSpaces = new Map<string, BrowserTaskSpace>([[DEFAULT_TASK_SPACE_ID, initialTaskSpace()]]);
  private activeTaskSpaceId = DEFAULT_TASK_SPACE_ID;
  private parking: HTMLDivElement | null = null;
  private listeners = new Set<() => void>();
  private sequence = 0;

  acquire(tabId = this.activeSpace().activeTabId): BrowserWebviewEntry {
    const existing = tabId ? this.tabs.get(tabId) : null;
    return existing || this.createTab({ taskSpaceId: this.activeTaskSpaceId, owner: this.activeSpace().owner });
  }

  createTab(input: TaskSpaceInput & { taskSpaceId?: string; url?: string; activate?: boolean } = {}): BrowserWebviewEntry {
    const id = `browser-tab-${Date.now().toString(36)}-${++this.sequence}`;
    const taskSpaceId = String(input.taskSpaceId || input.id || this.activeTaskSpaceId || DEFAULT_TASK_SPACE_ID);
    const space = this.ensureTaskSpace(taskSpaceId, input);
    const wrapper = document.createElement('div');
    wrapper.dataset.frakioBrowserWrapper = 'true';
    wrapper.dataset.browserTabId = id;
    wrapper.style.cssText = 'position:relative;width:100%;height:100%;display:flex;background:#fff;';
    const webview = document.createElement('webview') as BrowserGuest;
    webview.dataset.frakioBrowserWebview = 'true';
    webview.dataset.browserTabId = id;
    webview.setAttribute('partition', BROWSER_PARTITION);
    webview.setAttribute('src', input.url ? normalizeBrowserUrl(input.url) : 'about:blank');
    webview.setAttribute('style', 'flex:1;width:100%;height:100%;min-width:0;min-height:0;border:0;');
    wrapper.appendChild(webview);
    const entry: BrowserWebviewEntry = { id, taskSpaceId, wrapper, webview, title: '', url: input.url ? normalizeBrowserUrl(input.url) : 'about:blank', status: input.url ? 'loading' : 'idle', documentVersion: 0 };
    this.tabs.set(id, entry);
    if (!space.activeTabId || input.activate !== false) {
      space.activeTabId = id;
      this.activeTaskSpaceId = taskSpaceId;
    }
    this.bindEntry(entry);
    this.ensureParking().appendChild(wrapper);
    this.emit();
    return entry;
  }

  activate(tabId: string): BrowserWebviewEntry {
    const entry = this.tabs.get(tabId);
    if (!entry) throw new Error('浏览器标签不存在。');
    const space = this.ensureTaskSpace(entry.taskSpaceId);
    space.activeTabId = tabId;
    this.activeTaskSpaceId = entry.taskSpaceId;
    this.emit();
    return entry;
  }

  activateTaskSpace(taskSpaceId: string): BrowserTaskSpaceSnapshot {
    this.activeTaskSpaceId = this.ensureTaskSpace(taskSpaceId).id;
    this.emit();
    return this.snapshot();
  }

  park(wrapper?: HTMLDivElement): void {
    if (wrapper) this.ensureParking().appendChild(wrapper);
  }

  close(tabId: string): void {
    const entry = this.tabs.get(tabId);
    if (!entry) return;
    entry.wrapper.remove();
    this.tabs.delete(tabId);
    const space = this.taskSpaces.get(entry.taskSpaceId);
    if (space?.activeTabId === tabId) space.activeTabId = this.spaceTabs(entry.taskSpaceId).at(-1)?.id || '';
    if (this.activeTaskSpaceId === entry.taskSpaceId && !space?.activeTabId) {
      const fallback = [...this.tabs.values()].at(-1);
      if (fallback) {
        this.activeTaskSpaceId = fallback.taskSpaceId;
        this.ensureTaskSpace(fallback.taskSpaceId).activeTabId = fallback.id;
      }
    }
    this.emit();
  }

  configureTaskSpace(input: TaskSpaceInput = {}): void {
    const id = String(input.id || this.activeTaskSpaceId || DEFAULT_TASK_SPACE_ID);
    const space = this.ensureTaskSpace(id, input);
    if (input.threadId !== undefined) space.threadId = String(input.threadId || '');
    if (input.runId !== undefined) space.runId = String(input.runId || '');
    if (input.owner) space.owner = input.owner;
    if (input.status) space.status = input.status;
    this.activeTaskSpaceId = id;
    this.emit();
  }

  setTabStatus(tabId: string, status: BrowserTabStatus): void {
    const entry = this.tabs.get(tabId);
    if (!entry) return;
    entry.status = status;
    const space = this.taskSpaces.get(entry.taskSpaceId);
    if (space) space.status = status;
    this.emit();
  }

  get(tabId = this.activeSpace().activeTabId): BrowserWebviewEntry | null {
    return this.tabs.get(tabId) || null;
  }

  findByUrl(taskSpaceId: string, url: string): BrowserWebviewEntry | null {
    return this.spaceTabs(taskSpaceId).find((entry) => entry.url === url) || null;
  }

  snapshot(taskSpaceId = this.activeTaskSpaceId): BrowserTaskSpaceSnapshot {
    const space = this.ensureTaskSpace(taskSpaceId);
    return {
      ...space,
      tabs: this.spaceTabs(space.id).map((entry) => ({
        id: entry.id,
        taskSpaceId: entry.taskSpaceId,
        title: entry.title,
        url: entry.url,
        status: entry.status,
        active: entry.id === space.activeTabId,
      })),
    };
  }

  allTabs(): BrowserTabSnapshot[] {
    return [...this.tabs.values()].map((entry) => {
      const space = this.taskSpaces.get(entry.taskSpaceId);
      return {
        id: entry.id,
        taskSpaceId: entry.taskSpaceId,
        title: entry.title,
        url: entry.url,
        status: entry.status,
        active: entry.taskSpaceId === this.activeTaskSpaceId && entry.id === space?.activeTabId,
      };
    });
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  destroy(): void {
    for (const entry of this.tabs.values()) entry.wrapper.remove();
    this.tabs.clear();
    this.taskSpaces.clear();
    this.taskSpaces.set(DEFAULT_TASK_SPACE_ID, initialTaskSpace());
    this.activeTaskSpaceId = DEFAULT_TASK_SPACE_ID;
    this.parking?.remove();
    this.parking = null;
    this.emit();
  }

  private activeSpace(): BrowserTaskSpace {
    return this.ensureTaskSpace(this.activeTaskSpaceId);
  }

  private ensureTaskSpace(id: string, input: TaskSpaceInput = {}): BrowserTaskSpace {
    const cleanId = String(id || DEFAULT_TASK_SPACE_ID);
    let space = this.taskSpaces.get(cleanId);
    if (!space) {
      space = initialTaskSpace(cleanId, input);
      this.taskSpaces.set(cleanId, space);
    }
    return space;
  }

  private spaceTabs(taskSpaceId: string): BrowserWebviewEntry[] {
    return [...this.tabs.values()].filter((entry) => entry.taskSpaceId === taskSpaceId);
  }

  private bindEntry(entry: BrowserWebviewEntry): void {
    const update = (status?: BrowserTabStatus) => {
      try { entry.url = entry.webview.getURL() || entry.url; entry.title = entry.webview.getTitle() || entry.title || new URL(entry.url).hostname; } catch {}
      if (status) entry.status = status;
      this.emit();
    };
    entry.webview.addEventListener('did-start-loading', () => update('loading'));
    entry.webview.addEventListener('did-stop-loading', () => update(this.taskSpaces.get(entry.taskSpaceId)?.owner === 'agent' ? 'agent' : 'idle'));
    entry.webview.addEventListener('did-navigate', () => { entry.documentVersion += 1; update(); });
    entry.webview.addEventListener('did-navigate-in-page', () => { entry.documentVersion += 1; update(); });
    entry.webview.addEventListener('page-title-updated', () => update());
    entry.webview.addEventListener('render-process-gone', () => update('failed'));
  }

  private emit(): void { for (const listener of this.listeners) listener(); }

  private ensureParking(): HTMLDivElement {
    if (this.parking?.isConnected) return this.parking;
    const existing = document.getElementById(PARKING_ID);
    if (existing instanceof HTMLDivElement) return (this.parking = existing);
    const parking = document.createElement('div');
    parking.id = PARKING_ID;
    parking.setAttribute('aria-hidden', 'true');
    parking.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;pointer-events:none;overflow:hidden;';
    document.body.appendChild(parking);
    this.parking = parking;
    return parking;
  }
}

export const browserWebviewPool = new BrowserWebviewPool();

export function normalizeBrowserUrl(value: string): string {
  const input = String(value || '').trim();
  if (!input) return 'https://www.bing.com/';
  const candidate = /^[a-z][a-z\d+.-]*:\/\//i.test(input) ? input : `https://${input}`;
  const url = new URL(candidate);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('仅支持 http 或 https 网页地址。');
  return url.toString();
}
