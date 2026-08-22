import { browserWebviewPool, normalizeBrowserUrl, type BrowserGuest, type BrowserWebviewEntry } from './browser-webview-pool';

type AgentCommand = { requestId: string; action: string; payload?: Record<string, any> };
type ElementReference = { ref: string; selector: string; documentVersion: number; tabId: string; risk: string; label: string };
type PendingApproval = { resolve: (allowed: boolean) => void; timer: number };
const refsByTab = new Map<string, Map<string, ElementReference>>();
const pendingApprovals = new Map<string, PendingApproval>();
let installed = false;
let browserRuntimeEnabled = true;
let browserVisualsEnabled = true;

void fetch('/api/state').then((response) => response.json()).then((state) => {
  browserRuntimeEnabled = state?.features?.frakioBrowserRuntime !== false;
  browserVisualsEnabled = state?.features?.frakioBrowserVisuals !== false;
}).catch(() => {});

function sendVisual(entry: BrowserWebviewEntry, payload: Record<string, unknown>): void {
  if (browserVisualsEnabled) entry.webview.send('frakio-browser:agent-visual', payload);
}

function commandTaskSpaceId(payload: Record<string, any> = {}): string {
  const context = payload.runtimeContext || {};
  return String(payload.taskSpaceId || `browser-${context.threadId || 'task'}-${context.runId || 'run'}`);
}

function activeEntry(payload: Record<string, any> = {}): BrowserWebviewEntry {
  const expectedTaskSpaceId = commandTaskSpaceId(payload);
  const tabId = String(payload.tabId || browserWebviewPool.snapshot(expectedTaskSpaceId).activeTabId || '');
  const entry = browserWebviewPool.get(tabId);
  if (!entry) throw Object.assign(new Error('浏览器没有可操作的标签。'), { code: 'browser_tab_missing' });
  if (entry.taskSpaceId !== expectedTaskSpaceId) throw Object.assign(new Error('浏览器标签不属于当前任务。'), { code: 'browser_task_space_mismatch' });
  if (browserWebviewPool.snapshot(entry.taskSpaceId).owner === 'user') throw Object.assign(new Error('用户正在控制浏览器。'), { code: 'browser_user_controlling' });
  browserWebviewPool.activate(entry.id);
  window.dispatchEvent(new CustomEvent('frakio:browser-agent-active', { detail: { taskSpaceId: entry.taskSpaceId, tabId: entry.id } }));
  return entry;
}

async function waitForLoad(webview: BrowserGuest, expectedUrl: string, timeoutMs = 30000): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.clearTimeout(probe);
      webview.removeEventListener('did-stop-loading', onStop);
      webview.removeEventListener('did-fail-load', onFail);
      callback();
    };
    const onStop = () => finish(resolve);
    const onFail = (event: Event) => {
      const detail = event as Event & { errorCode?: number; isMainFrame?: boolean };
      if (detail.errorCode === -3 || detail.isMainFrame === false) return;
      finish(() => reject(Object.assign(new Error('网页加载失败。'), { code: 'browser_load_failed' })));
    };
    const timer = window.setTimeout(() => finish(() => reject(Object.assign(new Error('网页加载超时。'), { code: 'browser_load_timeout' }))), timeoutMs);
    webview.addEventListener('did-stop-loading', onStop, { once: true });
    webview.addEventListener('did-fail-load', onFail);
    const probe = window.setTimeout(() => {
      try {
        const current = webview.getURL();
        if (current && current !== 'about:blank' && current === expectedUrl && !webview.isLoading()) finish(resolve);
      } catch {}
    }, 100);
  });
}

async function snapshot(entry: BrowserWebviewEntry) {
  const result = await entry.webview.executeJavaScript<any>(String.raw`(() => {
    const clean = value => String(value || '').replace(/\s+/g, ' ').trim()
    const selector = element => {
      if (element.id) return '#' + CSS.escape(element.id)
      const parts = []; let node = element
      while (node && node !== document.documentElement && parts.length < 7) {
        let part = node.localName
        const siblings = node.parentElement ? [...node.parentElement.children].filter(child => child.localName === node.localName) : []
        if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')'
        parts.unshift(part); node = node.parentElement
      }
      return parts.join(' > ')
    }
    const interactive = [...document.querySelectorAll('a[href],button,input,textarea,select,[role="button"],[role="link"],[contenteditable="true"]')]
      .filter(element => { const style = getComputedStyle(element); const rect = element.getBoundingClientRect(); return style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0 })
      .slice(0, 500).map((element, index) => ({ ref: 'e' + (index + 1), selector: selector(element), tag: element.localName, role: element.getAttribute('role') || '', name: clean(element.getAttribute('aria-label') || element.getAttribute('title') || element.getAttribute('alt') || element.innerText || element.value).slice(0, 300), type: element.getAttribute('type') || '', href: element.href || '', disabled: Boolean(element.disabled) }))
    return { url: location.href, title: document.title, text: clean(document.body?.innerText).slice(0, 30000), interactive }
  })()`);
  const references = new Map<string, ElementReference>();
  for (const item of result.interactive || []) {
    const label = `${item.name || ''} ${item.type || ''}`.toLowerCase();
    const risk = /submit|send|publish|delete|remove|purchase|buy|pay|authorize|confirm|log\s?in|sign\s?in|提交|发送|发布|删除|购买|支付|授权|确认|登录/.test(label) ? 'external_action' : '';
    references.set(item.ref, { ref: item.ref, selector: item.selector, documentVersion: entry.documentVersion, tabId: entry.id, risk, label: String(item.name || item.type || item.tag || item.ref) });
  }
  refsByTab.set(entry.id, references);
  return { tabId: entry.id, taskSpaceId: entry.taskSpaceId, documentVersion: entry.documentVersion, ...result, interactive: (result.interactive || []).map(({ selector: _selector, ...item }: any) => item) };
}

function reference(entry: BrowserWebviewEntry, value: string): ElementReference {
  const ref = refsByTab.get(entry.id)?.get(String(value || '').replace(/^@/, ''));
  if (!ref || ref.documentVersion !== entry.documentVersion) throw Object.assign(new Error('元素引用已失效，请重新获取页面快照。'), { code: 'browser_stale_reference' });
  return ref;
}

async function targetRect(entry: BrowserWebviewEntry, refValue: string) {
  const ref = reference(entry, refValue);
  return entry.webview.executeJavaScript<any>(`(() => { const element = document.querySelector(${JSON.stringify(ref.selector)}); if (!element) return null; element.scrollIntoView({ block: 'center', inline: 'center' }); const rect = element.getBoundingClientRect(); return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }; })()`);
}

async function click(entry: BrowserWebviewEntry, payload: Record<string, any>) {
  const ref = reference(entry, payload.ref);
  if (ref.risk) {
    const requestId = `browser-approval-${crypto.randomUUID()}`;
    const allowed = await new Promise<boolean>((resolve) => {
      const timer = window.setTimeout(() => {
        pendingApprovals.delete(requestId);
        resolve(false);
      }, 40_000);
      pendingApprovals.set(requestId, { resolve, timer });
      window.dispatchEvent(new CustomEvent('frakio:browser-agent-active', { detail: { taskSpaceId: entry.taskSpaceId, tabId: entry.id } }));
      window.setTimeout(() => window.dispatchEvent(new CustomEvent('frakio:browser-approval-requested', { detail: { requestId, taskSpaceId: entry.taskSpaceId, tabId: entry.id, ref: ref.ref, label: ref.label, risk: ref.risk } })), 120);
    });
    if (!allowed) throw Object.assign(new Error('用户未批准该浏览器操作。'), { code: 'browser_approval_denied' });
    if (browserWebviewPool.snapshot(entry.taskSpaceId).owner !== 'agent') throw Object.assign(new Error('用户正在控制浏览器。'), { code: 'browser_user_controlling' });
  }
  const rect = await targetRect(entry, payload.ref);
  if (!rect) throw Object.assign(new Error('目标元素已经不存在。'), { code: 'browser_stale_reference' });
  const x = Math.round(rect.x + rect.width / 2); const y = Math.round(rect.y + rect.height / 2);
  sendVisual(entry, { type: 'click', x, y, rect, label: String(payload.label || '') });
  await new Promise((resolve) => window.setTimeout(resolve, 220));
  entry.webview.sendInputEvent({ type: 'mouseMove', x, y });
  entry.webview.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
  entry.webview.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  await new Promise((resolve) => window.setTimeout(resolve, 350));
  return { tabId: entry.id, url: entry.webview.getURL(), clicked: payload.ref };
}

async function fill(entry: BrowserWebviewEntry, payload: Record<string, any>) {
  const ref = reference(entry, payload.ref); const text = String(payload.text || ''); const rect = await targetRect(entry, payload.ref);
  if (!rect) throw Object.assign(new Error('目标输入框已经不存在。'), { code: 'browser_stale_reference' });
  sendVisual(entry, { type: 'fill', x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, rect });
  const applied = await entry.webview.executeJavaScript<boolean>(`(() => { const element = document.querySelector(${JSON.stringify(ref.selector)}); if (!element || !('value' in element) || String(element.type || '').toLowerCase() === 'password') return false; element.focus(); const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')?.set; if (setter) setter.call(element, ${JSON.stringify(text)}); else element.value = ${JSON.stringify(text)}; element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${JSON.stringify(text)} })); element.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`, true);
  if (!applied) throw Object.assign(new Error('该输入框不能由 Agent 填写。密码请由用户接管后输入。'), { code: 'browser_sensitive_input' });
  return { tabId: entry.id, filled: payload.ref, textLength: text.length };
}

async function handleCommand(command: AgentCommand): Promise<unknown> {
  if (!browserRuntimeEnabled) throw Object.assign(new Error('Frakio 浏览器运行时已关闭。'), { code: 'feature_disabled' });
  const payload = command.payload || {};
  if (command.action === 'browser.open') {
    const context = payload.runtimeContext || {}; const taskSpaceId = commandTaskSpaceId(payload); const url = normalizeBrowserUrl(payload.url);
    browserWebviewPool.configureTaskSpace({ id: taskSpaceId, threadId: String(context.threadId || ''), runId: String(context.runId || ''), owner: 'agent', status: 'agent' });
    const reusable = payload.reuse !== false ? browserWebviewPool.findByUrl(taskSpaceId, url) : null;
    const entry = reusable ? browserWebviewPool.activate(reusable.id) : browserWebviewPool.createTab({ taskSpaceId, threadId: String(context.threadId || ''), runId: String(context.runId || ''), owner: 'agent', status: 'agent', url, activate: true });
    browserWebviewPool.setTabStatus(entry.id, 'agent');
    window.dispatchEvent(new CustomEvent('frakio:browser-agent-active', { detail: { taskSpaceId, tabId: entry.id } }));
    await waitForLoad(entry.webview, url);
    return { taskSpace: browserWebviewPool.snapshot(taskSpaceId), tabId: entry.id, url: entry.webview.getURL() || url };
  }
  if (command.action === 'browser.tabs') {
    const taskSpaceId = commandTaskSpaceId(payload);
    const tabId = String(payload.tabId || '');
    if (tabId && browserWebviewPool.get(tabId)?.taskSpaceId !== taskSpaceId) throw Object.assign(new Error('浏览器标签不属于当前任务。'), { code: 'browser_task_space_mismatch' });
    if (payload.operation === 'switch') browserWebviewPool.activate(tabId);
    if (payload.operation === 'close') browserWebviewPool.close(tabId);
    return browserWebviewPool.snapshot(taskSpaceId);
  }
  if (command.action === 'browser.handoff') {
    const taskSpaceId = commandTaskSpaceId(payload); const owner = payload.owner === 'agent' ? 'agent' : 'user'; browserWebviewPool.configureTaskSpace({ id: taskSpaceId, owner, status: owner === 'agent' ? 'agent' : 'waiting_user' }); refsByTab.clear(); return browserWebviewPool.snapshot(taskSpaceId);
  }
  if (command.action === 'browser.complete') {
    const taskSpaceId = commandTaskSpaceId(payload); const before = browserWebviewPool.snapshot(taskSpaceId); browserWebviewPool.configureTaskSpace({ id: taskSpaceId, owner: 'user', status: 'completed' }); if (payload.keep !== true) for (const tab of before.tabs) browserWebviewPool.close(tab.id); refsByTab.clear(); return browserWebviewPool.snapshot(taskSpaceId);
  }
  const entry = activeEntry(payload); browserWebviewPool.setTabStatus(entry.id, 'agent');
  if (command.action === 'browser.snapshot') return snapshot(entry);
  if (command.action === 'browser.click') return click(entry, payload);
  if (command.action === 'browser.fill') return fill(entry, payload);
  if (command.action === 'browser.scroll') { const deltaY = Math.max(-3000, Math.min(3000, Number(payload.deltaY || 700))); sendVisual(entry, { type: 'scroll', deltaY }); entry.webview.sendInputEvent({ type: 'mouseWheel', x: Number(payload.x || 300), y: Number(payload.y || 300), deltaY, deltaX: 0, canScroll: true }); await new Promise((resolve) => window.setTimeout(resolve, 250)); return { tabId: entry.id, deltaY }; }
  if (command.action === 'browser.screenshot') { const image = await entry.webview.capturePage(); return { tabId: entry.id, dataUrl: image.toDataURL(), url: entry.webview.getURL() }; }
  throw Object.assign(new Error(`不支持的浏览器命令：${command.action}`), { code: 'browser_command_unsupported' });
}

export function installBrowserAgentController(): void {
  if (installed) return;
  const bridge = window.frakioDesktop?.browser;
  if (!bridge?.onAgentCommand || !bridge.respondAgentCommand) return;
  installed = true;
  window.addEventListener('frakio:browser-approval-resolved', (event) => {
    const detail = (event as CustomEvent<{ requestId?: string; allowed?: boolean }>).detail || {};
    const pending = pendingApprovals.get(String(detail.requestId || ''));
    if (!pending) return;
    pendingApprovals.delete(String(detail.requestId || ''));
    window.clearTimeout(pending.timer);
    pending.resolve(detail.allowed === true);
  });
  bridge.onAgentCommand((command) => { void handleCommand(command).then((result) => bridge.respondAgentCommand({ requestId: command.requestId, ok: true, result }), (error) => bridge.respondAgentCommand({ requestId: command.requestId, ok: false, error: error instanceof Error ? error.message : '浏览器操作失败。', code: String((error as any)?.code || 'browser_command_failed') })); });
  bridge.onOpenTab?.(({ url }) => {
    try {
      const current = browserWebviewPool.snapshot();
      browserWebviewPool.createTab({ taskSpaceId: current.id, owner: current.owner, status: current.owner === 'agent' ? 'agent' : 'idle', url, activate: true });
    } catch {}
  });
}
