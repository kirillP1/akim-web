import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { chromium } from 'playwright';

const port = 4323;
const app = `http://localhost:${port}/`;
const issuer = 'https://cybercore.example';
const clientId = 'vetka-browser';
const did = 'did:cybercore:e2e_agent';
const topic = '#/thread/' + encodeURIComponent('https://example.com/cybercore-discussion');
const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...keyPair.publicKey.export({ format: 'jwk' }), kid: 'test-key', use: 'sig', alg: 'RS256' };

const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--port', String(port), '--strictPort'], {
  stdio: 'ignore',
  env: {
    ...process.env,
    VITE_CYBERCORE_OIDC_ISSUER: issuer,
    VITE_CYBERCORE_OIDC_CLIENT_ID: clientId,
    VITE_CYBERCORE_OIDC_DID_CLAIM: 'did',
  },
});

function token(nonce, invalidSignature) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: jwk.kid })).toString('base64url');
  const body = Buffer.from(JSON.stringify({
    iss: issuer, aud: clientId, sub: 'account-1', iat: now, exp: now + 120,
    nonce, did, name: 'Тестовый агент',
  })).toString('base64url');
  const message = header + '.' + body;
  const signature = sign('RSA-SHA256', Buffer.from(message), keyPair.privateKey);
  if (invalidSignature) signature[0] ^= 1;
  return message + '.' + signature.toString('base64url');
}

async function waitForApp() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      if ((await fetch(app)).ok) return;
    } catch {
      /* Vite ещё запускается. */
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Vite не запустился');
}

let browser;
try {
  await waitForApp();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE });
  const context = await browser.newContext();
  const codes = new Map();
  let mode = 'wrong-state';
  let tokenRequests = 0;
  const headers = { 'access-control-allow-origin': new URL(app).origin };
  await context.route(issuer + '/**', async (route) => {
    const url = new URL(route.request().url());
    switch (url.pathname) {
      case '/.well-known/openid-configuration':
        return route.fulfill({ headers, json: {
          issuer,
          authorization_endpoint: issuer + '/authorize',
          token_endpoint: issuer + '/token',
          jwks_uri: issuer + '/jwks',
          code_challenge_methods_supported: ['S256'],
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
        } });
      case '/authorize': {
        const params = url.searchParams;
        assert.equal(params.get('client_id'), clientId);
        assert.equal(params.get('redirect_uri'), app);
        assert.equal(params.get('code_challenge_method'), 'S256');
        const code = randomUUID();
        codes.set(code, { nonce: params.get('nonce'), challenge: params.get('code_challenge'), mode });
        const callback = new URL(app);
        callback.searchParams.set('code', code);
        callback.searchParams.set('state', mode === 'wrong-state' ? 'different-state' : params.get('state'));
        const href = callback.href.replaceAll('&', '&amp;');
        return route.fulfill({ contentType: 'text/html; charset=utf-8',
          body: `<!doctype html><title>Тестовый CyberCore</title><a href="${href}">Подтвердить вход</a>` });
      }
      case '/token': {
        tokenRequests += 1;
        const params = new URLSearchParams(route.request().postData());
        const code = params.get('code');
        const issued = codes.get(code);
        assert.ok(issued);
        codes.delete(code);
        assert.equal(params.get('client_id'), clientId);
        assert.equal(params.get('redirect_uri'), app);
        assert.equal(createHash('sha256').update(params.get('code_verifier')).digest('base64url'), issued.challenge);
        return route.fulfill({ headers, json: {
          token_type: 'Bearer', access_token: 'test-access-token',
          id_token: token(issued.nonce, issued.mode === 'wrong-signature'),
        } });
      }
      case '/jwks':
        return route.fulfill({ headers, json: { keys: [jwk] } });
      default:
        return route.abort();
    }
  });

  const page = await context.newPage();
  const enterFrom = async (target) => {
    await page.goto(target);
    await page.click('#profile-button');
    await page.click('#login-cybercore');
    await page.waitForURL(issuer + '/authorize**');
    await page.getByText('Подтвердить вход', { exact: true }).click();
  };
  await enterFrom(app + topic);
  await page.getByText('Ответ CyberCore не совпадает с запросом входа', { exact: true }).waitFor();
  assert.equal(tokenRequests, 0);
  assert.equal(await page.locator('#profile-button').isVisible(), true);

  mode = 'wrong-signature';
  await enterFrom(app + topic);
  await page.getByText('Не удалось проверить вход через CyberCore или открыть локальный ключ Nostr.').waitFor();
  assert.equal(await page.locator('#profile-button').isVisible(), true);

  mode = 'valid';
  await enterFrom(app + topic);
  await page.waitForSelector('#composer');
  assert.equal(new URL(page.url()).hash, topic);
  assert.equal(new URL(page.url()).search, '');
  await page.click('#profile-link');
  await page.locator('#cybercore-verified-did').getByText(did, { exact: true }).waitFor();
  const pubkey = await page.locator('dd code').allTextContents().then((items) => items.find((item) => /^[0-9a-f]{64}$/.test(item)));
  assert.ok(pubkey);

  await page.reload();
  await page.locator('#cybercore-verified-did').getByText(did, { exact: true }).waitFor();
  await page.click('#profile-logout');
  await enterFrom(app + topic);
  await page.waitForSelector('#composer');
  await page.click('#profile-link');
  await page.getByText(pubkey, { exact: true }).waitFor();
  console.log('CyberCore OIDC: проверены переход, возврат, state, подпись, PKCE и повторный вход с тем же ключом.');
} finally {
  await browser?.close();
  server.kill();
}
