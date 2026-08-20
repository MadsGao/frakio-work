import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';

const baseUrl = process.env.FRAKIO_E2E_URL || 'http://127.0.0.1:5173';
const executablePath = process.env.FRAKIO_E2E_BROWSER || '';
const browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const errors = [];

page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
page.on('pageerror', (error) => errors.push(error.message));

const multilineValue = (lineCount) => Array.from({ length: lineCount }, (_, index) => `第 ${index + 1} 行`).join('\n');

async function textareaMetrics(selector) {
  return page.evaluate((textareaSelector) => {
    const textarea = document.querySelector(textareaSelector);
    if (!(textarea instanceof HTMLTextAreaElement)) return null;
    const style = getComputedStyle(textarea);
    return {
      clientHeight: textarea.clientHeight,
      height: textarea.getBoundingClientRect().height,
      lineHeight: Number.parseFloat(style.lineHeight),
      maxLines: Number.parseFloat(style.getPropertyValue('--composer-textarea-max-lines')),
      overflowY: style.overflowY,
      scrollHeight: textarea.scrollHeight,
      transitionDuration: style.transitionDuration,
      transitionProperty: style.transitionProperty,
    };
  }, selector);
}

async function inspectTextareaAutoHeight({ input, label, selector }) {
  const empty = await textareaMetrics(selector);
  assert.ok(empty, `${label}: textarea is missing`);
  assert.equal(empty.maxLines, 6, `${label}: textarea must cap at six lines`);
  assert.ok(empty.transitionProperty.includes('height'), `${label}: textarea height no longer animates`);
  assert.notEqual(empty.transitionDuration, '0s', `${label}: textarea height animation is disabled`);

  await input.fill(multilineValue(6));
  await page.waitForTimeout(220);
  const sixLines = await textareaMetrics(selector);
  assert.ok(sixLines, `${label}: six-line textarea is missing`);
  assert.ok(sixLines.height > empty.height + sixLines.lineHeight * 3, `${label}: textarea did not grow to six lines`);
  assert.ok(Math.abs(sixLines.height - sixLines.lineHeight * 6) <= 2, `${label}: textarea did not stop at six rendered lines`);
  assert.equal(sixLines.overflowY, 'hidden', `${label}: six lines should not scroll internally`);

  await input.fill(multilineValue(7));
  await page.waitForTimeout(220);
  const sevenLines = await textareaMetrics(selector);
  assert.ok(sevenLines, `${label}: seven-line textarea is missing`);
  assert.ok(Math.abs(sevenLines.height - sixLines.height) <= 1, `${label}: textarea grew beyond six lines`);
  assert.ok(sevenLines.scrollHeight > sevenLines.clientHeight, `${label}: seventh line is not internally scrollable`);
  assert.equal(sevenLines.overflowY, 'auto', `${label}: seventh line did not enable internal scrolling`);

  await input.fill('');
  await page.waitForTimeout(220);
  const restored = await textareaMetrics(selector);
  assert.ok(restored, `${label}: restored textarea is missing`);
  assert.ok(Math.abs(restored.height - empty.height) <= 1, `${label}: textarea did not shrink after clearing`);
}

async function inspectReducedMotionTextarea(selector) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const reduced = await textareaMetrics(selector);
  assert.ok(reduced, 'reduced motion: textarea is missing');
  assert.equal(reduced.transitionDuration, '0s', 'reduced motion: textarea height animation remains enabled');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
}

async function setSidebarCollapsed(collapsed) {
  const collapse = page.getByRole('button', { name: '收起侧边栏' });
  const expand = page.getByRole('button', { name: '展开侧边栏' });
  if (collapsed && await collapse.count()) await collapse.click();
  if (!collapsed && await expand.count()) await expand.click();
  await page.waitForTimeout(250);
}

async function inspectLayout({ appearance, collapsed, height, name, width }) {
  await page.setViewportSize({ width, height });
  await setSidebarCollapsed(collapsed);
  await page.evaluate((value) => {
    document.querySelector('.mac-desktop-shell')?.setAttribute('data-appearance', value);
  }, appearance);
  await page.waitForTimeout(200);

  const geometry = await page.evaluate(() => {
    const read = (selector) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        borderBottom: style.borderBottomWidth,
        borderTop: style.borderTopWidth,
        boxShadow: style.boxShadow,
        bottom: rect.bottom,
        height: rect.height,
        width: rect.width,
        x: rect.x,
        y: rect.y,
      };
    };
    return {
      agent: read('.new-chat-agent-wrap'),
      composer: read('.new-chat-composer'),
      heading: read('.new-chat-center h1'),
      project: read('.new-chat-project-row'),
      stack: read('.new-chat-input-stack'),
    };
  });

  for (const [key, value] of Object.entries(geometry)) assert.ok(value, `${name}: missing ${key}`);
  const headingCenter = geometry.heading.x + geometry.heading.width / 2;
  const stackCenter = geometry.stack.x + geometry.stack.width / 2;
  assert.ok(Math.abs(headingCenter - stackCenter) <= 1, `${name}: heading and input are not centered together`);
  assert.ok(Math.abs(geometry.agent.x - geometry.stack.x) <= 1, `${name}: agent picker is not aligned to the input`);
  assert.ok(Math.abs(geometry.composer.width - geometry.stack.width) <= 1, `${name}: foreground composer and rear deck widths differ`);
  assert.ok(Math.abs(geometry.stack.width - geometry.project.width - 2) <= 1, `${name}: project row is not contained by the rear deck border`);
  assert.ok(geometry.composer.height >= (width <= 720 ? 112 : 128), `${name}: composer is shorter than its target height`);
  assert.equal(geometry.project.height, 50, `${name}: project tray geometry changed`);
  assert.ok(Math.abs(geometry.stack.bottom - geometry.composer.bottom - 42) <= 1, `${name}: visible project tray height changed`);
  assert.equal(geometry.stack.borderTop, '1px', `${name}: outer border must remain one pixel`);
  assert.equal(geometry.stack.borderBottom, '1px', `${name}: outer border must remain one pixel`);
  assert.equal(geometry.composer.borderTop, '1px', `${name}: foreground composer border changed`);
  assert.equal(geometry.composer.borderBottom, '1px', `${name}: foreground composer border changed`);
  assert.equal(geometry.project.borderTop, '0px', `${name}: project tray added an extra border`);
  assert.equal(geometry.project.borderBottom, '0px', `${name}: project row added a second border`);
  assert.equal(geometry.stack.boxShadow.includes('inset'), false, `${name}: outer surface added an inset outline`);
  assert.equal(geometry.composer.boxShadow.includes('inset'), false, `${name}: foreground composer added an inset outline`);

  await page.screenshot({ path: `output/playwright/new-chat-layout-${name}.png` });
}

async function inspectConversationComposer() {
  await setSidebarCollapsed(false);
  const thread = page.getByRole('button', { name: /参与 Agent：/ }).first();
  await thread.click();
  await page.locator('.composer-shell > .composer').waitFor({ state: 'visible' });

  const geometry = await page.evaluate(() => {
    const rect = (selector) => {
      const bounds = document.querySelector(selector)?.getBoundingClientRect();
      if (!bounds) return null;
      return {
        bottom: bounds.bottom,
        height: bounds.height,
        left: bounds.left,
        right: bounds.right,
        top: bounds.top,
        width: bounds.width,
        x: bounds.x,
        y: bounds.y,
      };
    };
    const card = rect('.composer-shell > .composer');
    const toolbar = rect('.composer-shell > .composer .composer-toolbar');
    const textarea = rect('.composer-shell > .composer textarea');
    const leftTools = rect('.composer-shell > .composer .composer-left-tools');
    const rightTools = rect('.composer-shell > .composer .composer-right-tools');
    if (!card || !toolbar || !textarea || !leftTools || !rightTools) return null;
    const cardStyle = getComputedStyle(document.querySelector('.composer-shell > .composer'));
    return {
      card,
      cardBorder: cardStyle.borderTopWidth,
      cardBorderColor: cardStyle.borderColor,
      cardShadow: cardStyle.boxShadow,
      leftTools,
      rightTools,
      textarea,
      toolbar,
    };
  });

  assert.ok(geometry, 'conversation: composer layers are missing');
  assert.equal(geometry.cardBorder, '1px', 'conversation: foreground card border changed');
  assert.ok(geometry.card.height >= 120, 'conversation: empty composer is shorter than 120px');
  assert.ok(geometry.toolbar.bottom <= geometry.card.bottom + 1, 'conversation: toolbar overflows the composer');
  assert.ok(geometry.leftTools.x >= geometry.toolbar.x, 'conversation: left tools overflow the toolbar');
  assert.ok(geometry.rightTools.right <= geometry.toolbar.right + 1, 'conversation: right tools overflow the toolbar');

  const input = page.getByRole('textbox', { name: '随意输入，随意@' });
  await input.focus();
  const focusedChrome = await page.evaluate(() => {
    const style = getComputedStyle(document.querySelector('.composer-shell > .composer'));
    return { border: style.borderColor, shadow: style.boxShadow };
  });
  assert.equal(focusedChrome.border, geometry.cardBorderColor, 'conversation: focus changed border color');
  assert.equal(focusedChrome.shadow, geometry.cardShadow, 'conversation: focus changed outer shadow');
  await inspectTextareaAutoHeight({ input, label: 'conversation', selector: '.composer-shell > .composer textarea' });
  const expanded = await page.evaluate(() => {
    const card = document.querySelector('.composer-shell > .composer')?.getBoundingClientRect();
    const textarea = document.querySelector('.composer-shell > .composer textarea')?.getBoundingClientRect();
    const toolbar = document.querySelector('.composer-shell > .composer .composer-toolbar')?.getBoundingClientRect();
    if (!card || !textarea || !toolbar) return null;
    return { cardBottom: card.bottom, textareaHeight: textarea.height, toolbarTop: toolbar.top };
  });
  assert.ok(expanded, 'conversation multiline: composer layers are missing');
  assert.ok(Math.abs(expanded.textareaHeight - geometry.textarea.height) <= 1, 'conversation multiline: cleared textarea did not return to its baseline height');
  assert.ok(expanded.cardBottom >= expanded.toolbarTop, 'conversation multiline: toolbar detached from the composer');

  await page.screenshot({ path: 'output/playwright/conversation-composer-layers.png' });
}

async function inspectColleagueGroupComposer() {
  await page.getByRole('button', { name: '同事' }).click();
  const group = page.getByRole('button', { name: '群组 Max、Nora' });
  await group.waitFor({ state: 'visible' });
  await group.click();
  await page.locator('.colleague-group-row.active').waitFor({ state: 'visible' });
  const input = page.locator('.composer-shell > .composer textarea');
  await input.waitFor({ state: 'visible' });
  await inspectTextareaAutoHeight({ input, label: 'colleague group', selector: '.composer-shell > .composer textarea' });
}

async function inspectColleagueAgentComposer() {
  const maxAgent = page.locator('[data-colleague-item^="agent:"]', { hasText: 'Max' }).first();
  await maxAgent.waitFor({ state: 'visible' });
  await maxAgent.click();
  await page.locator('.rail-agent-row.active:not(.colleague-group-row)').waitFor({ state: 'visible' });
  const input = page.locator('.composer-shell > .composer textarea');
  await input.waitFor({ state: 'visible' });
  await inspectTextareaAutoHeight({ input, label: 'colleague agent', selector: '.composer-shell > .composer textarea' });
}

try {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  const closeGuide = page.getByRole('button', { name: /(稍后处理|进入工作台)/ });
  await closeGuide.waitFor({ state: 'visible', timeout: 45000 }).catch(() => null);
  if (await closeGuide.count()) await closeGuide.click();
  const decline = page.getByRole('button', { name: '不发送' });
  if (await decline.count()) await decline.click();
  const workbench = page.getByRole('button', { name: '工作台' });
  if (await workbench.count()) await workbench.click();
  const newChat = page.getByRole('button', { name: '新对话' });
  if (await newChat.count()) await newChat.first().click();
  await page.getByRole('heading', { name: '我们接下来做点什么？' }).waitFor({ state: 'visible' });
  await mkdir('output/playwright', { recursive: true });

  await inspectLayout({ appearance: 'light', collapsed: false, height: 900, name: 'light-1440x900-expanded', width: 1440 });
  await inspectLayout({ appearance: 'dark', collapsed: false, height: 768, name: 'dark-1152x768-expanded', width: 1152 });
  await inspectLayout({ appearance: 'dark', collapsed: true, height: 768, name: 'dark-1152x768-collapsed', width: 1152 });
  await inspectLayout({ appearance: 'light', collapsed: false, height: 700, name: 'light-900x700-expanded', width: 900 });
  await inspectLayout({ appearance: 'dark', collapsed: true, height: 844, name: 'dark-390x844-collapsed', width: 390 });

  await page.setViewportSize({ width: 1152, height: 768 });
  await setSidebarCollapsed(true);
  const input = page.getByRole('textbox', { name: '随意输入，随意@' });
  await inspectTextareaAutoHeight({ input, label: 'new chat', selector: '.new-chat-composer textarea' });
  await inspectReducedMotionTextarea('.new-chat-composer textarea');

  const stackGeometry = await page.evaluate(() => {
    const composer = document.querySelector('.new-chat-composer')?.getBoundingClientRect();
    const project = document.querySelector('.new-chat-project-row')?.getBoundingClientRect();
    if (!composer || !project) return null;
    return { composerBottom: composer.bottom, projectTop: project.top };
  });
  assert.ok(stackGeometry, 'new chat: input stack is missing');
  assert.ok(Math.abs(stackGeometry.composerBottom - stackGeometry.projectTop - 8) <= 1, 'new chat: foreground overlap with the project tray changed');

  await inspectConversationComposer();
  await inspectColleagueGroupComposer();
  await inspectColleagueAgentComposer();
  await page.getByRole('button', { name: '群组 Max、Nora' }).click();
  await page.locator('.colleague-group-row.active').waitFor({ state: 'visible' });

  const relevantErrors = errors.filter((value) => !value.includes('favicon'));
  assert.deepEqual(relevantErrors, [], `Browser console errors: ${relevantErrors.join(' | ')}`);
  console.log('Playwright new chat layout checks passed.');
} finally {
  await browser.close();
}
