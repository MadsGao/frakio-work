import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const sourceUrl = new URL('./main.tsx', import.meta.url);

test('Frakio Cloud settings expose wallet and official model entries', async () => {
  const source = await readFile(sourceUrl, 'utf8');
  assert.match(source, /title: 'Frakio Cloud'/);
  assert.match(source, /id: 'cloudWallet', label: '钱包'/);
  assert.match(source, /id: 'cloudModels', label: '官方模型'/);
  assert.match(source, /activeSection === 'cloudWallet'/);
  assert.match(source, /activeSection === 'cloudModels'/);
});

test('sidebar balance is compact while Cloud detail money stays precise', async () => {
  const source = await readFile(sourceUrl, 'utf8');
  assert.match(source, /formatCloudYuanCompact\(cloudAccount\.wallet\.availableMicroyuan\)/);
  assert.match(source, /const scaled = \(absolute \+ 5_000n\) \/ 10_000n/);
  assert.match(source, /padStart\(6, '0'\)/);
});

test('Cloud wallet keeps voucher redemption without a test recharge flow', async () => {
  const source = await readFile(sourceUrl, 'utf8');
  assert.match(source, /function cloudActionErrorMessage\(error: unknown, fallback: string\)/);
  assert.match(source, /replace\(\/\^Error invoking remote method '\[\^'\]\+'\:\\s\*\/i, ''\)/);
  assert.match(source, /redeemVoucher\?\.\(voucherCode\.trim\(\)\)/);
  assert.match(source, /setVoucherMessage\(cloudActionErrorMessage\(error, '卡密兑换失败。'\)\)/);
  assert.match(source, /disabled=\{voucherBusy \|\| !voucherCode\.trim\(\)\}/);
  assert.doesNotMatch(source, /测试充值|支付通道待接入|cloudRechargeMode|createRecharge|completeTestRecharge|getCapabilities|cloud-recharge/);
});

test('Cloud voucher form fills its desktop row and stacks on narrow windows', async () => {
  const styles = await readFile(new URL('./styles.css', import.meta.url), 'utf8');
  assert.match(styles, /\.cloud-voucher-form\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) auto/);
  assert.match(styles, /\.cloud-voucher-form input\s*\{[^}]*width:\s*100%[^}]*max-width:\s*none/);
  assert.match(styles, /\.cloud-wallet-funding-grid\s*\{[^}]*grid-template-columns:\s*repeat\(4, minmax\(0, 1fr\)\)/);
  assert.match(styles, /@media \(max-width:720px\)\s*\{[\s\S]{0,400}?\.cloud-wallet-funding-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(styles, /\.cloud-voucher-form\s*\{[^}]*flex-direction:\s*column/);
  assert.match(styles, /\.mac-desktop-shell\[data-appearance='dark'\] \.cloud-wallet-funding-card\s*\{[^}]*background:\s*#2d2d2d/);
  assert.doesNotMatch(styles, /cloud-recharge-dialog|cloud-recharge-options/);
});

test('Cloud wallet provides external funding and order lookup without local order history', async () => {
  const source = await readFile(sourceUrl, 'utf8');
  assert.match(source, /const cloudWalletShopUrl = 'https:\/\/9\.plus\/shop\/frakio-work'/);
  assert.match(source, /const cloudWalletOrderUrl = 'https:\/\/9\.plus\/order'/);
  assert.match(source, /amount: 5, bonus: 0/);
  assert.match(source, /amount: 10, bonus: 0/);
  assert.match(source, /amount: 25, bonus: 0/);
  assert.match(source, /amount: 50, bonus: 0/);
  assert.match(source, /amount: 100, bonus: 2/);
  assert.match(source, /amount: 200, bonus: 5/);
  assert.match(source, /amount: 500, bonus: 12/);
  assert.match(source, /amount: 1000, bonus: 25/);
  assert.match(source, /openExternalUrl\(cloudWalletShopUrl\)/);
  assert.match(source, /openExternalUrl\(cloudWalletOrderUrl\)/);
  assert.doesNotMatch(source, /voucherHistory|voucher-history|localStorage\.setItem\([^\n]*voucher/i);
});
