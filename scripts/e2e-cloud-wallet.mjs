import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const baseUrl = process.env.FRAKIO_E2E_URL || 'http://127.0.0.1:5173';
const executablePath = process.env.FRAKIO_E2E_BROWSER || '';
const browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const errors = [];

await page.addInitScript(() => {
  window.__externalLinks = [];
  const account = {
    authenticated: true,
    userSub: 'wallet-e2e-user',
    profile: { displayName: 'Wallet Tester', plan: 'free' },
    wallet: {
      availableMicroyuan: '2500000',
      reservedMicroyuan: '0',
      paidAvailableMicroyuan: '2500000',
      bonusAvailableMicroyuan: '0',
      totalRechargeMicroyuan: '2500000',
      totalSpentMicroyuan: '0',
    },
  };
  window.frakioDesktop = {
    platform: 'darwin',
    openExternal: async (url) => {
      window.__externalLinks.push(url);
      return { ok: true };
    },
    auth: {
      getState: async () => ({ status: 'authenticated', user: { sub: 'wallet-e2e-user', name: 'Wallet Tester', username: 'wallet-tester' } }),
      onStateChanged: () => () => {},
    },
    cloud: {
      getAccount: async () => account,
      getUsage: async () => ({ items: [], nextCursor: null, userSub: 'wallet-e2e-user' }),
      getModels: async () => [],
      redeemVoucher: async (code) => {
        if (code === 'INVALID') throw new Error('卡密无效。');
        return { denominationMicroyuan: '1000000', bonusMicroyuan: '0', totalCreditMicroyuan: '1000000' };
      },
    },
  };
});

page.on('console', (message) => {
  if (message.type() === 'error' && !message.text().includes('favicon')) errors.push(message.text());
});
page.on('pageerror', (error) => errors.push(error.message));
await page.route('**/api/auth/status', async (route) => {
  await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ managed: false, authenticated: true }) });
});

try {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  const closeGuide = page.getByRole('button', { name: /(稍后处理|进入工作台)/ });
  await closeGuide.waitFor({ state: 'visible', timeout: 20000 }).catch(() => null);
  if (await closeGuide.count()) await closeGuide.click();
  const decline = page.getByRole('button', { name: '不发送' });
  if (await decline.count()) await decline.click();

  await page.getByRole('button', { name: '打开用户菜单' }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '钱包', exact: true }).click();
  await page.getByRole('heading', { name: '钱包', exact: true }).waitFor({ state: 'visible' });

  assert.equal(await page.getByText('测试充值', { exact: true }).count(), 0, '钱包仍显示测试充值');
  assert.equal(await page.getByText('支付通道待接入', { exact: true }).count(), 0, '钱包仍显示支付占位');
  assert.equal(await page.locator('.cloud-recharge-dialog').count(), 0, '钱包仍渲染充值弹窗');
  assert.equal(await page.getByRole('heading', { name: '余额充值', exact: true }).count(), 1, '钱包没有余额充值模块');
  assert.equal(await page.getByText('Wallet Tester', { exact: true }).count(), 0, '钱包仍展示旧账户身份行');

  const fundingCards = page.locator('.cloud-wallet-funding-card');
  assert.equal(await fundingCards.count(), 8, '充值档位数量不正确');
  assert.deepEqual(await fundingCards.evaluateAll((cards) => cards.map((card) => ({ amount: card.dataset.amount, bonus: card.dataset.bonus }))), [
    { amount: '5', bonus: '0' },
    { amount: '10', bonus: '0' },
    { amount: '25', bonus: '0' },
    { amount: '50', bonus: '0' },
    { amount: '100', bonus: '2' },
    { amount: '200', bonus: '5' },
    { amount: '500', bonus: '12' },
    { amount: '1000', bonus: '25' },
  ], '充值档位或赠金不正确');
  assert.equal(await fundingCards.first().evaluate((card) => getComputedStyle(card.parentElement).gridTemplateColumns.split(' ').length), 4, '桌面端充值卡不是四列布局');
  await fundingCards.nth(0).click();
  await page.getByRole('button', { name: '订单查询', exact: true }).click();
  assert.deepEqual(await page.evaluate(() => window.__externalLinks), ['https://9.plus/shop/frakio-work', 'https://9.plus/order'], '外部购买或订单查询地址不正确');

  const form = page.locator('.cloud-voucher-form');
  const voucherInput = form.getByLabel('卡密');
  const redeemButton = form.getByRole('button', { name: '兑换卡密', exact: true });
  const desktopFormLayout = await form.evaluate((element) => {
    const input = element.querySelector('input');
    const button = element.querySelector('button');
    return { formWidth: element.getBoundingClientRect().width, inputWidth: input?.getBoundingClientRect().width || 0, buttonWidth: button?.getBoundingClientRect().width || 0 };
  });
  assert.ok(desktopFormLayout.inputWidth >= desktopFormLayout.formWidth - desktopFormLayout.buttonWidth - 8, `桌面端卡密输入框没有填满兑换区：${desktopFormLayout.inputWidth}/${desktopFormLayout.formWidth}`);
  assert.equal(await redeemButton.isDisabled(), true, '空卡密时兑换按钮仍可提交');

  await voucherInput.fill('VALID');
  await redeemButton.click();
  await page.getByText('已到账 ¥1.00', { exact: true }).waitFor({ state: 'visible' });
  assert.equal(await voucherInput.inputValue(), '', '兑换成功后没有清空卡密');

  await voucherInput.fill('INVALID');
  await redeemButton.click();
  await page.getByText('卡密无效。', { exact: true }).waitFor({ state: 'visible' });
  assert.equal(await voucherInput.inputValue(), 'INVALID', '兑换失败后没有保留卡密');

  await page.setViewportSize({ width: 700, height: 900 });
  assert.equal(await fundingCards.first().evaluate((card) => getComputedStyle(card.parentElement).gridTemplateColumns.split(' ').length), 2, '窄窗口下充值卡不是两列布局');
  const narrowLayout = await form.evaluate((element) => {
    const input = element.querySelector('input');
    const button = element.querySelector('button');
    const root = element.closest('.cloud-wallet-funding');
    return {
      direction: getComputedStyle(element).flexDirection,
      rootRight: root?.getBoundingClientRect().right || 0,
      inputRight: input?.getBoundingClientRect().right || 0,
      buttonRight: button?.getBoundingClientRect().right || 0,
      inputWidth: input?.getBoundingClientRect().width || 0,
    };
  });
  assert.equal(narrowLayout.direction, 'column', '窄窗口下卡密表单没有改为纵向布局');
  assert.ok(narrowLayout.inputWidth > 0, '窄窗口下卡密输入框不可见');
  assert.ok(narrowLayout.inputRight <= narrowLayout.rootRight + 1, '窄窗口下卡密输入框溢出账户卡');
  assert.ok(narrowLayout.buttonRight <= narrowLayout.rootRight + 1, '窄窗口下兑换按钮溢出账户卡');
  assert.deepEqual(errors, [], `钱包页出现浏览器错误：${errors.join(' | ')}`);
  console.log('Playwright Cloud wallet flow passed.');
} finally {
  await browser.close();
}
