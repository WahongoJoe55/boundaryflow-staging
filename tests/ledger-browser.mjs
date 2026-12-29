import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ acceptDownloads: true });
const page = await context.newPage();
const errors = [];
page.on('pageerror', error => errors.push(error.message));

// The browser preview is deliberately isolated: the Supabase SDK is stubbed,
// auth is not connected, and no request is sent to either Supabase project.
await page.route('https://unpkg.com/@supabase/supabase-js@2.119.0**', route =>
  route.fulfill({ contentType: 'application/javascript', body: `
    window.supabase = { createClient: () => ({
      auth: {
        getSession: async () => ({ data: { session: null }, error: null }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } })
      }
    }) };
  ` })
);
await page.route('https://*.supabase.co/**', route => route.abort());
await page.goto('http://127.0.0.1:4173/?bf_regression=1', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(700);
await page.evaluate(() => { document.body.classList.remove('bf-auth-checking'); document.body.classList.add('bf-authenticated'); window.__bfUserId = 'ledger-browser-test-user'; });
await page.evaluate(() => window.__BF_FIRST_VISIT_TEST__.wire());
assert.equal(await page.locator('#bfFirstVisitIntro').count(), 1, 'first-visit introduction is present');
assert.equal(await page.locator('.bf-product-mock').count(), 4, 'tour uses four interface-style BoundaryFlow mockups');
assert.match(await page.locator('.bf-product-mock').nth(0).getAttribute('aria-label'), /project name.*agreed scope.*client message/i, 'first scene mockup is labelled accessibly');
assert.match(await page.locator('.bf-product-mock').nth(2).innerText(), /Likely additional|CONFIDENCE|RISK/, 'analysis mockup labels the decision, confidence and risk');
assert.match(await page.locator('.bf-product-mock').nth(3).innerText(), /SUGGESTED RESPONSE|Save analysis/, 'final mockup labels the response and save action');

assert.equal(await page.locator('#bfFirstVisitIntro').evaluate(el => el.classList.contains('open')), false, 'intro is not shown before auth state transition');
await page.evaluate(() => window.__BF_FIRST_VISIT_TEST__.show());
assert.equal(await page.locator('#bfFirstVisitIntro').evaluate(el => el.classList.contains('open')), true, 'new account sees first-visit introduction');
await page.locator('#bfFirstVisitDismiss').click();
assert.equal(await page.locator('#bfFirstVisitIntro').evaluate(el => el.classList.contains('open')), false, 'dismiss closes the introduction');
assert.equal(await page.evaluate(() => localStorage.getItem('boundaryflow_workspace_intro_v1__ledger-browser-test-user')), 'seen', 'dismissal is saved per account');
assert.equal(await page.locator('#bfIllustratedGuideBtn').isVisible(), true, 'illustrated guide shortcut remains visible in authenticated workspace');
await page.locator('#bfIllustratedGuideBtn').click();
assert.equal(await page.locator('#bfFirstVisitIntro').evaluate(el => el.classList.contains('open')), true, 'returning user can replay the illustrated guide');
await page.locator('#bfFirstVisitDismiss').click();
await page.evaluate(() => { window.__bfUserId = 'second-ledger-browser-user'; window.__BF_FIRST_VISIT_TEST__.show(); });
assert.equal(await page.locator('#bfFirstVisitIntro').evaluate(el => el.classList.contains('open')), true, 'a different account gets its own first-visit introduction');
await page.evaluate(() => { window.__bfUserId = 'ledger-browser-test-user'; window.__BF_FIRST_VISIT_TEST__.close(false); });

const project = page.locator('#projectName');
const details = page.locator('.bf-ledger-details');
await project.fill('Client Alpha');
await details.locator('summary').click();
const status = page.locator('#bfLedgerStatus');
const entries = page.locator('#bfLedgerList .bf-ledger-entry');
const count = page.locator('#bfLedgerCount');

async function add(type, title, detail, source='email', state='not_specified') {
  await page.locator('#bfLedgerType').selectOption(type);
  await page.locator('#bfLedgerTitle').fill(title);
  await page.locator('#bfLedgerDetail').fill(detail);
  await page.locator('#bfLedgerSource').selectOption(source);
  await page.locator('#bfLedgerStatusValue').selectOption(state);
  await page.locator('#bfLedgerAdd').click();
  await page.waitForTimeout(30);
  assert.match(await status.innerText(), /Record added/);
}

// 1. Empty ledger is a valid state and the core app remains available.
assert.match(await page.locator('#bfLedgerList').innerText(), /No project records yet/);
assert.equal(await count.innerText(), '0 records');
assert.ok(await page.locator('#analyzeBtn').count(), 'core analysis control exists');

// 2. Add records across multiple supported record types.
await add('baseline', 'Agreed scope', 'Five static pages.', 'agreement');
await add('approval', 'Copy approved', 'Client approved homepage copy.', 'email', 'approved');

// 3. Newest records appear first and counts remain accurate.
assert.equal(await count.innerText(), '2 records');
assert.match(await entries.first().innerText(), /Copy approved/);
assert.match(await entries.nth(1).innerText(), /Agreed scope/);

// 4. Project separation: switch project, save a record, and switch back.
await project.fill('Client Beta');
await page.waitForTimeout(30);
assert.match(await page.locator('#bfLedgerList').innerText(), /No project records yet/);
await add('change_request', 'Extra page requested', 'Client requested a sixth page.');
await project.fill('Client Alpha');
await page.waitForTimeout(30);
assert.equal(await count.innerText(), '2 records');
assert.doesNotMatch(await page.locator('#bfLedgerList').innerText(), /Extra page requested/);

// 5. JSON export contains metadata and the expected Alpha records.
const jsonDownloadPromise = page.waitForEvent('download');
await page.locator('#bfLedgerExport').click();
const jsonDownload = await jsonDownloadPromise;
const jsonPath = await jsonDownload.path();
const fs = await import('node:fs/promises');
const json = JSON.parse(await fs.readFile(jsonPath, 'utf8'));
assert.equal(json.recordCount, 2);
assert.equal(json.projectName, 'Client Alpha');
assert.equal(json.storage, 'local browser only; not cloud-synced');
assert.equal(json.records.length, 2);

// 6. CSV export has the expected header and two data rows.
const csvDownloadPromise = page.waitForEvent('download');
await page.locator('#bfLedgerExportCsv').click();
const csvDownload = await csvDownloadPromise;
const csvPath = await csvDownload.path();
const csv = await fs.readFile(csvPath, 'utf8');
assert.ok(csv.charCodeAt(0) === 0xFEFF, 'CSV includes UTF-8 BOM');
assert.match(csv.slice(csv.charCodeAt(0) === 0xFEFF ? 1 : 0), /^type,title,detail,status,sourceType,/);
assert.equal((csv.match(/\r\n/g) || []).length, 2);

// 7. CSV/JSON preserve commas, quotes, newlines and Unicode characters.
const complex = 'Line one, says "yes".\nLine two — café ✓';
await add('evidence', 'Complex text', complex, 'other');
const complexDownloadPromise = page.waitForEvent('download');
await page.locator('#bfLedgerExport').click();
const complexDownload = await complexDownloadPromise;
const complexJson = JSON.parse(await fs.readFile(await complexDownload.path(), 'utf8'));
assert.equal(complexJson.records.find(record => record.title === 'Complex text')?.detail, complex);

// 8. Empty export is valid and does not crash.
await project.fill('Empty Project');
await page.waitForTimeout(30);
assert.match(await page.locator('#bfLedgerList').innerText(), /No project records yet/);
const emptyDownloadPromise = page.waitForEvent('download');
await page.locator('#bfLedgerExport').click();
const emptyDownload = await emptyDownloadPromise;
const emptyJson = JSON.parse(await fs.readFile(await emptyDownload.path(), 'utf8'));
assert.equal(emptyJson.recordCount, 0);
assert.deepEqual(emptyJson.records, []);

// 9. Reload preserves entries in this browser and does not mix projects.
await project.fill('Client Alpha');
await page.waitForTimeout(30);
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForTimeout(700);
await page.evaluate(() => { document.body.classList.remove('bf-auth-checking'); document.body.classList.add('bf-authenticated'); window.__bfUserId = 'ledger-browser-test-user'; bfLedgerRestoreProjectName(); bfLedgerRender(); });
assert.equal(await page.locator('#projectName').inputValue(), 'Client Alpha', 'last selected project name is restored after reload');
await page.locator('.bf-ledger-details summary').click();
await page.waitForTimeout(30);
assert.equal(await page.locator('#bfLedgerCount').innerText(), '3 records');
assert.match(await page.locator('#bfLedgerList').innerText(), /Complex text/);
await page.locator('#projectName').fill('Client Beta');
await page.waitForTimeout(30);
assert.equal(await page.locator('#bfLedgerCount').innerText(), '1 record');
assert.match(await page.locator('#bfLedgerList').innerText(), /Extra page requested/);

assert.deepEqual(errors, [], 'no uncaught browser errors');
console.log('PASS: all nine isolated ledger browser checks');
await browser.close();
