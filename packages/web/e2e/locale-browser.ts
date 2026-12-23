import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import en from '../src/locales/en-ui.json';
import zh from '../src/locales/zh-CN.ui.json';
import fixtureText from '../src/locales/zh-CN.fixture.json';
import { startWorkbenchBrowser } from './workbench-browser';

const host = await startWorkbenchBrowser();
const browser = await chromium.launch({ channel: process.platform === 'darwin' ? 'chrome' : undefined, headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(`${host.url}#/settings`);
  const selector = page.getByRole('combobox', { name: en['language.label'] });
  await selector.waitFor();
  assert.equal(await selector.inputValue(), 'en');
  await selector.focus();
  await page.keyboard.press(en['language.chinese'].slice(0, 1).toLowerCase());
  await page.keyboard.press('Tab');
  const chineseSelector = page.getByRole('combobox', { name: zh['language.label'] });
  await chineseSelector.waitFor();
  assert.equal(await chineseSelector.inputValue(), 'zh-CN');
  await page.reload();
  await chineseSelector.waitFor();
  assert.equal(await chineseSelector.inputValue(), 'zh-CN');
  await page.goto(`${host.url}#/home`);
  await page.getByRole('heading', { name: zh['nav.home'], exact: true }).waitFor();
  const projectTitle = page.getByRole('textbox', { name: zh['home.projectTitle'] });
  if (!await projectTitle.isVisible()) await page.getByText(zh['home.addProject'], { exact: true }).click();
  await projectTitle.fill(fixtureText.input);
  assert.equal(await projectTitle.inputValue(), fixtureText.input);
  await page.goto(`${host.url}#/settings`);
  await page.getByRole('combobox', { name: zh['language.label'] }).selectOption('en');
  assert.equal(await page.getByRole('combobox', { name: en['language.label'] }).inputValue(), 'en');
  await page.evaluate(() => {
    const key = `cortx.display-language.v1:${window.location.origin}`;
    localStorage.setItem(key, 'unsupported');
  });
  await page.reload();
  assert.equal(await page.getByRole('combobox', { name: en['language.label'] }).inputValue(), 'en');
  console.log('Locale selection, persistence, Unicode input, and fallback passed');
} finally {
  await browser.close();
  await host.close();
}
