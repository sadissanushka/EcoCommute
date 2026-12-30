// Run from repository root with isolated test settings per MODULE4_TESTING_GUIDE.md.
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const root = process.cwd();
const load = (path) => require(root + '/services/' + path);
const env = process.env;
assert.equal(env.NODE_ENV, 'test');
assert.equal(new URL(env.DATABASE_URL).pathname, '/module4_test');
assert.equal(new URL(env.DATABASE_URL).hostname, '127.0.0.1');
assert.equal(env.DB_NAME, 'module4_test');
const jwt = load('safety/node_modules/jsonwebtoken');
const host = '127.0.0.1';
const base = 'http://' + host + ':28180';
Object.assign(env, {
  CORS_ORIGIN: 'http://127.0.0.1:23005,http://127.0.0.1:25173',
  AUTH_SERVICE_URL: 'http://127.0.0.1:23001',
  BOOKING_SERVICE_URL: 'http://127.0.0.1:23002',
  WALLET_SERVICE_URL: 'http://127.0.0.1:28083',
  SAFETY_SERVICE_URL: 'http://127.0.0.1:24400',
  ROUTING_SERVICE_URL: 'http://127.0.0.1:23000',
});
const { server, wss } = load('safety/dist/server');
assert.equal(load('safety/dist/services/mailer').mailerService.mode, 'memory');
function token(id, role) {
  return jwt.sign(
    {
      id,
      userId: id,
      sub: String(id),
      companyId: 1,
      role,
      corporateVerified: true,
      verified: true,
      email: 'test@example.invalid',
    },
    env.JWT_SECRET,
    { expiresIn: '10m' }
  );
}
async function run() {
  server.listen(24400, host);
  load('auth/dist/index').default.listen(23001, host);
  load('booking/dist/index').default.listen(23002, host);
  load('wallet/dist/index').app.listen(28083, host);
  load('routing-engine/dist/api/server')
    .createServer(new (load('routing-engine/dist/graph/graph').RoadGraph)())
    .listen(23000, host);
  load('gateway/dist/index').default.listen(28180, host);
  const browser = await chromium.launch({ executablePath: env.BROWSER_PATH, headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(20000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.log('Console', msg.text().slice(0, 160));
    });
    page.on('response', (res) => {
      if (res.status() >= 400) console.log('HTTP', res.status(), new URL(res.url()).pathname);
    });
    await page.route('**/*', (r) =>
      new URL(r.request().url()).hostname === host ? r.continue() : r.fulfill({ status: 204 })
    );
    await page.addInitScript(
      ({ admin, employee }) => {
        localStorage.setItem('ec_dashboard_token', admin);
        sessionStorage.setItem('access_token', employee);
        sessionStorage.setItem(
          'user_profile',
          JSON.stringify({ id: 7, role: 'employee', verified: true, fullName: 'Fixture' })
        );
      },
      { admin: token(1, 'admin'), employee: token(7, 'employee') }
    );
    await page.goto('http://127.0.0.1:23005/admin/safety');
    await page.getByText('Connected', { exact: true }).waitFor();
    await page.getByLabel('Trip ID').fill('9999999');
    await page.getByText('No incidents match these filters.').waitFor();
    await page.getByLabel('Trip ID').fill('1');
    const report = async () => {
      const response = await fetch(base + '/sos', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token(5, 'employee'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ tripId: 1, lat: 6.9, lng: 79.95 }),
      });
      assert.equal(response.status, 201);
      return (await response.json()).event;
    };
    for (const dropped of [false, true]) {
      if (dropped) for (const ws of wss.clients) ws.terminate();
      const event = await report();
      const row = page.locator('tbody tr').filter({ hasText: '#' + event.id });
      await row.first().waitFor();
      await report();
      assert.equal(await row.count(), 1);
      await row.first().getByText('View').click();
      await page.locator('.leaflet-container').waitFor();
      if (event.status === 'open') {
        await page.getByRole('button', { name: 'Acknowledge' }).click();
        await page
          .getByText(/Acknowledged ·/)
          .first()
          .waitFor();
      }
      await page.locator('textarea').fill('Review fixture only');
      page.once('dialog', (dialog) => dialog.accept());
      await page.getByText('Resolve incident').click();
      await page
        .getByText(/Resolved ·/)
        .first()
        .waitFor();
      await page.getByLabel('Close details').click();
    }
    console.log('PASS dashboard, real-time, duplicate, map, actions and reconnect');
    await page.route('**/safety/admin/incidents?*', (r) => r.fulfill({ status: 503 }), { times: 1 });
    await page.getByLabel('Refresh incidents').click();
    await page.getByText('Retry', { exact: true }).click();
    await page.getByText('No incidents match these filters.').waitFor();
    console.log('PASS retry after intentional 503');
    // Use the actual commuter page and a separate driver socket on the seeded corridor.
    const rider = await browser.newPage();
    rider.setDefaultTimeout(15000);
    rider.on('pageerror', (e) => errors.push(e.message));
    await rider.route('**/*', (r) =>
      new URL(r.request().url()).hostname === host ? r.continue() : r.fulfill({ status: 204 })
    );
    await rider.addInitScript(
      (access) => {
        sessionStorage.setItem('access_token', access);
        sessionStorage.setItem(
          'user_profile',
          JSON.stringify({ id: 5, role: 'employee', verified: true, fullName: 'Test rider' })
        );
      },
      token(5, 'employee')
    );
    await rider.goto('http://127.0.0.1:25173/#/tracking/1');
    await rider.getByText('RFC 6455 Telematics Live').waitFor();
    const { once } = require('node:events');
    const WS = load('safety/node_modules/ws');
    const driver = new WS('ws://127.0.0.1:24400/ws', ['bearer.' + token(2, 'driver')]);
    await once(driver, 'open');
    driver.send(JSON.stringify({ v: 1, type: 'join', tripId: 1 }));
    await once(driver, 'message');
    const fix = async (lat) => {
      await new Promise((resolve) => setTimeout(resolve, 550));
      driver.send(
        JSON.stringify({
          v: 1,
          type: 'location',
          tripId: 1,
          accuracy: 5,
          lng: 79.9547,
          lat,
          recordedAt: new Date().toISOString(),
        })
      );
    };
    await fix(6.9042);
    await fix(6.9042);
    for (let n = 0; n < 3; n++) await fix(7.04);
    await rider
      .getByText(/Automatic SOS recorded/)
      .first()
      .waitFor();
    await page.locator('tbody').getByText('Automatic SOS').first().waitFor();
    await fix(6.9042);
    await fix(6.9042);
    await rider
      .getByText(/Automatic SOS recorded/)
      .first()
      .waitFor({ state: 'hidden' });
    driver.close();
    await rider.close();
    await page.locator('tbody tr').filter({ hasText: 'Automatic SOS' }).first().getByText('View').click();
    await page.locator('textarea').fill('Drill ended');
    page.once('dialog', (dialog) => dialog.accept());
    await page.getByText('Resolve incident').click();
    await page
      .getByText(/Resolved ·/)
      .first()
      .waitFor();
    console.log('PASS severe driver telemetry, automatic SOS on both pages and recovery');
    await page.goto('http://127.0.0.1:25173/#/settings');
    const toggle = page.getByRole('switch', { name: /Women-only/ });
    await toggle.waitFor();
    await page.waitForFunction(() => !document.querySelector('[role=switch]').disabled);
    const original = await toggle.isChecked();
    await toggle.click();
    await page.getByText('Preference saved').waitFor();
    await page.reload();
    await toggle.waitFor();
    await page.waitForFunction(() => !document.querySelector('[role=switch]').disabled);
    assert.equal(await toggle.isChecked(), !original);
    await toggle.click();
    await page.getByText('Preference saved').waitFor();
    const offer = await fetch(base + '/rides', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token(10, 'employee'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'offer',
        origin: { lat: 6.898, lng: 79.921 },
        destination: { lat: 6.9344, lng: 79.8428 },
        womenOnly: true,
      }),
    });
    assert.equal(offer.status, 201);
    await page.goto('http://127.0.0.1:25173/#/rides');
    const locked = page.getByRole('checkbox', { name: /Women-only · required/ });
    await locked.waitFor();
    assert.equal(await locked.isDisabled(), true);
    assert.equal(await locked.isChecked(), true);
    await page.getByText('Search Ranked Matches').click();
    await page.getByText('Confirm Match', { exact: true }).first().click();
    await page.getByText('Confirmed ✓').first().waitFor();
    console.log('PASS locked preference, matching and confirmation');
    assert.deepEqual(errors, []);
    console.log('PASS preference save, reload, restore and page errors');
  } finally {
    await browser.close();
  }
}
run().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  }
);
