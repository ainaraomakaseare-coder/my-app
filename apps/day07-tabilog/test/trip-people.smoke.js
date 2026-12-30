/*
 * 一緒に行った人とアカウントの紐付け（2026-12-30〜）を実ブラウザで確かめる。
 * - 旅行ページの「〇〇と一緒」に、アカウント参加者とゲスト参加者が1つの並びで出る（同じ人は1回）
 * - 「参加する」を押すと、一緒に行った人の中から自分を選べ、選んだ名前を guestName で送る
 * - 割り勘の「払った人・割る人」に、記録した人が別の人でも自分（ログイン中）とアカウント参加者が出る
 * 実行: node test/trip-people.smoke.js   （要 playwright）
 */
const path = require('path');
const http = require('http');
const fs = require('fs');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; }
  else { console.log('  NG  ' + name + (extra ? '  -> ' + extra : '')); fail++; }
}

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const rel = decodeURIComponent(req.url.split('?')[0].split('#')[0]);
      const file = path.join(ROOT, rel === '/' ? 'index.html' : rel);
      if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404); return res.end('not found');
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'text/plain' });
      res.end(fs.readFileSync(file));
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

const ME = { name: 'アリス', email: 'alice@example.com', accountId: '111111', token: 'a'.repeat(64) };
const BOB = { accountId: '222222', name: 'ボブ', joinedAt: '2026-12-01T00:00:00Z' };

(async () => {
  const { server, port } = await startServer();
  const BASE = `http://127.0.0.1:${port}/`;
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 420, height: 1400 }, locale: 'ja-JP' });
  const page = await ctx.newPage();
  page.on('dialog', (d) => d.accept());
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  let trip = { id: 'trip_p1', title: '京都旅行', startDate: '2026-12-01', endDate: '2026-12-02', companions: ['ありす', 'ボブ', 'たろう'], coverPhotoId: '', tripType: '', settleUnit: 1 };
  let members = [BOB];
  let blocks = [];
  const joins = [];

  await page.addInitScript((o) => {
    localStorage.setItem('tabilog.tutorialDone', '1');
    localStorage.setItem('tabilog.tutorialTripDone', '1');
    localStorage.setItem('tabilog:my-trips', JSON.stringify([{ id: o.trip.id, title: o.trip.title, startDate: o.trip.startDate, endDate: o.trip.endDate, companions: o.trip.companions }]));
    localStorage.setItem('tabilog:user', JSON.stringify(o.user));
  }, { trip, user: ME });
  await page.route('**/', async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    body = body.replace(/<meta name="tabilog-api-endpoint" content="[^"]*">/, '<meta name="tabilog-api-endpoint" content="/api">');
    await route.fulfill({ response: res, body, headers: { ...res.headers(), 'content-type': 'text/html; charset=utf-8' } });
  });
  await page.route(/\/api\//, async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    const ok = (obj, status) => route.fulfill({ status: status || 200, contentType: 'application/json', body: JSON.stringify(obj) });
    if (p === '/api/trips/' + trip.id + '/join' && req.method() === 'POST') {
      const body = JSON.parse(req.postData() || '{}');
      joins.push(body);
      members = [BOB, { accountId: ME.accountId, name: ME.name, joinedAt: '2026-12-30T00:00:00Z' }];
      if (body.guestName) trip = { ...trip, companions: trip.companions.filter((c) => c !== body.guestName) };
      return ok({ members, accountId: ME.accountId, trip, linkedGuestName: body.guestName || undefined });
    }
    if (p === '/api/trips/' + trip.id) return ok({ trip, blocks, days: [], members, branches: [] });
    if (p === '/api/trips/' + trip.id + '/blocks' && req.method() === 'POST') {
      const b = JSON.parse(req.postData() || '{}');
      const blk = { id: 'blk_1', tripId: trip.id, date: b.date || '', time: b.time || '', label: b.label || '', category: b.category || 'sightseeing', entries: [] };
      blocks = [blk];
      return ok(blk, 201);
    }
    return ok({});
  });

  await page.goto(BASE);
  await page.click('text=' + trip.title);
  await page.waitForSelector('#btnJoinTrip', { state: 'visible' });
  await page.waitForTimeout(300);

  const comp1 = (await page.textContent('#tripCompanions')).trim();
  check('アカウント参加者とゲスト参加者が1行にまとまる', comp1 === 'ボブ・ありす・たろう と一緒', comp1);
  check('アカウントの人には印が付く', (await page.$$eval('#tripCompanions .companion-name.is-account', (els) => els.map((e) => e.textContent))).join() === 'ボブ');
  check('「アカウント参加：」の別の行は出さない', await page.$eval('#tripMembers', (el) => el.hidden));

  await page.click('#btnJoinTrip');
  await page.waitForSelector('#joinPicker');
  const choices = await page.$$eval('#joinPicker .chip-option', (els) => els.map((e) => e.textContent));
  check('自分を選ぶ欄：アカウント参加済みの人は出さない', JSON.stringify(choices) === JSON.stringify(['ありす', 'たろう']), JSON.stringify(choices));
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT + '-picker.png', clip: { x: 0, y: 0, width: 420, height: 520 } });
  await page.click('#joinPicker .chip-option:has-text("ありす")');
  await page.waitForFunction(() => !document.querySelector('#joinPicker'));
  await page.waitForFunction(() => document.querySelector('#btnJoinTrip').textContent === '参加済み');
  check('選んだ名前を guestName で送る', joins.length === 1 && joins[0].guestName === 'ありす', JSON.stringify(joins));
  const comp2 = (await page.textContent('#tripCompanions')).trim();
  check('紐付けたあと：自分は「と一緒」に出ず、ゲスト名も消える', comp2 === 'ボブ・たろう と一緒', comp2);
  const idx = await page.evaluate(() => JSON.parse(localStorage.getItem('tabilog:my-trips') || '[]')[0]);
  check('索引にアカウント参加者の名前を覚える', JSON.stringify(idx.memberNames) === JSON.stringify(['ボブ', 'アリス']), JSON.stringify(idx));
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT + '-joined.png', clip: { x: 0, y: 0, width: 420, height: 520 } });

  // 割り勘の候補：記録した人を「たろう」にしても、自分（アリス）とボブが出る
  await page.click('.block-add');
  await page.waitForSelector('.screen[data-screen="blockForm"].active');
  await page.fill('#blkLabel', '旅館');
  await page.click('#btnSaveBlock');
  await page.click('.toast-action-btn');
  await page.waitForSelector('.screen[data-screen="entryForm"].active');
  await page.$eval('#entAuthor', (el) => { el.value = 'たろう'; });
  await page.click('#btnAddCostItem');
  const row = page.locator('.cost-item-row').nth(0);
  await row.locator('.cost-item-label').fill('宿代');
  await row.locator('input[type="number"]').fill('9000');
  await row.locator('.cost-payer-toggle').click();
  const payers = await page.$$eval('.cost-payer-row [data-role="payer"] .chip-option', (els) => els.map((e) => e.textContent));
  check('払った人：記録した人・自分・アカウント参加者・ゲストが出る', JSON.stringify(payers) === JSON.stringify(['たろう', 'アリス', 'ボブ']), JSON.stringify(payers));
  if (process.env.SHOT) await page.locator('.cost-payer-row').screenshot({ path: process.env.SHOT + '-payer.png' });

  check('ページのエラーなし', !errors.length, errors.join('\n'));
  await browser.close();
  server.close();
  console.log(`trip-people: ${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
})();
