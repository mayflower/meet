import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {extname, join, normalize} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {build} from 'vite';

const MIME_BY_EXT: Record<string, string> = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

function makeFakeUserToken(email: string, name: string): string {
  const payload = {
    sub: `email:${email}`,
    email,
    name,
    is_admin: false,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
  const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `meet-user-${b64}.fakesig`;
}

test('Web-UI passwordless email OTP, magic-link fragment, and Chromium virtual WebAuthn passkeys flow', async () => {
  const workerRoot = fileURLToPath(new URL('..', import.meta.url));
  const uiDistDir = join(workerRoot, 'dist', 'ui');
  if (!existsSync(join(uiDistDir, 'app.js'))) {
    await build({
      root: workerRoot,
      configFile: fileURLToPath(new URL('../vite.ui.config.ts', import.meta.url)),
      logLevel: 'silent',
    });
  }

  const challengeId = randomUUID();
  const magicChallengeId = randomUUID();
  const userToken = makeFakeUserToken('alice@example.org', 'Alice Example');
  const passkeys: Array<{
    id: string;
    credentialId: string;
    device_label: string;
    transports: string[];
    created_at: string;
    last_used_at: string | null;
  }> = [];
  let magicVerified = false;
  let passkeyLogins = 0;

  const bootPayload = {
    failureReasons: {},
    instance: {
      assistantName: 'mAIstack meet',
      defaultLocale: 'de',
      botEmail: null,
      providers: {
        google_meet: true,
        google_meet_auth_session: false,
        teams: true,
        webex: true,
        zoom: true,
      },
      mail: {imapEnabled: false, smtpEnabled: true, senderAuth: 'gateway', allowedDomains: []},
      limits: {maxActiveMeetings: 15, lobbyTimeoutSeconds: 600, emptyRoomTimeoutSeconds: 300},
      retention: {audioHours: 24, transcriptDays: 30},
      oidc: {enabled: false, issuer: '', clientId: 'meet', allowedDomains: ['example.org']},
      emailAuth: {enabled: true, passkeysEnabled: true},
      calendarOAuth: {
        googleEnabled: false,
        microsoftEnabled: false,
        googleClientId: '',
        microsoftClientId: '',
        microsoftTenantId: 'common',
      },
      privacyUrl: '/privacy',
      enable_keyframes: true,
      llmSummaryEnabled: false,
      llmModel: '',
    },
  };

  const uiHtml = `<!DOCTYPE html>
<html lang="de" data-theme="dark" data-astryx-theme="stone">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>meet Passwordless Test</title>
  <link rel="stylesheet" href="/sdk/ui/app.css">
</head>
<body>
  <div id="root"></div>
  <script>window.__MEET_BOOT__ = ${JSON.stringify(bootPayload)};</script>
  <script type="module" src="/sdk/ui/app.js"></script>
</body>
</html>`;

  const readJsonBody = async (req: import('node:http').IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  };

  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://localhost');
    if (u.pathname === '/ui' || u.pathname === '/auth/email') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(uiHtml);
      return;
    }
    if (u.pathname.startsWith('/sdk/ui/')) {
      const rel = normalize(u.pathname.slice('/sdk/ui/'.length)).replace(/^(\.\.[/\\])+/, '');
      const filePath = join(uiDistDir, rel);
      const data = await readFile(filePath);
      res.writeHead(200, {'Content-Type': MIME_BY_EXT[extname(filePath)] || 'application/octet-stream'});
      res.end(data);
      return;
    }
    if (u.pathname === '/health/ready') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({status: 'ready'}));
      return;
    }
    if (u.pathname === '/v1/auth/email/start' && req.method === 'POST') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({challenge_id: challengeId, expires_in: 600, cooldown_seconds: 60}));
      return;
    }
    if (u.pathname === '/v1/auth/email/verify' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body.challenge_id === challengeId && body.code === '482917') {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(
          JSON.stringify({
            token: userToken,
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            user: {sub: 'email:alice', email: 'alice@example.org', name: 'Alice Example', is_admin: false},
            has_passkeys: passkeys.length > 0,
          }),
        );
        return;
      }
      if (body.challenge_id === magicChallengeId && body.token === 'magic-secret-token') {
        magicVerified = true;
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(
          JSON.stringify({
            token: userToken,
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            user: {sub: 'email:alice', email: 'alice@example.org', name: 'Alice Example', is_admin: false},
            has_passkeys: passkeys.length > 0,
          }),
        );
        return;
      }
      res.writeHead(401, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({detail: 'Invalid or expired sign-in code'}));
      return;
    }
    if (u.pathname === '/v1/auth/passkeys/register/options' && req.method === 'POST') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          challenge_id: 'pk-reg-1',
          options: {
            challenge: Buffer.from('register-challenge-32-bytes-0001').toString('base64url'),
            rp: {name: 'mAIstack meet', id: 'localhost'},
            user: {
              id: Buffer.from('alice-user-handle-32-bytes-00001').toString('base64url'),
              name: 'alice@example.org',
              displayName: 'Alice Example',
            },
            pubKeyCredParams: [{type: 'public-key', alg: -7}],
            timeout: 60000,
            attestation: 'none',
            authenticatorSelection: {residentKey: 'required', userVerification: 'preferred'},
            excludeCredentials: [],
          },
        }),
      );
      return;
    }
    if (u.pathname === '/v1/auth/passkeys/register/verify' && req.method === 'POST') {
      const body = await readJsonBody(req);
      assert.ok(body.credential?.rawId, 'Expected WebAuthn attestation credential rawId');
      const item = {
        id: randomUUID(),
        credentialId: body.credential.rawId,
        device_label: body.device_label || 'Passkey',
        transports: body.credential.response?.transports || ['internal'],
        created_at: new Date().toISOString(),
        last_used_at: null,
      };
      passkeys.push(item);
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(item));
      return;
    }
    if (u.pathname === '/v1/auth/passkeys' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({passkeys}));
      return;
    }
    if (u.pathname.startsWith('/v1/auth/passkeys/') && req.method === 'DELETE') {
      const id = u.pathname.slice('/v1/auth/passkeys/'.length);
      const idx = passkeys.findIndex((p) => p.id === id);
      if (idx >= 0) passkeys.splice(idx, 1);
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({deleted: true, id}));
      return;
    }
    if (u.pathname === '/v1/auth/passkeys/login/options' && req.method === 'POST') {
      const body = await readJsonBody(req);
      assert.equal(body.email, undefined, 'Discoverable passkey login must not bind typed email');
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          challenge_id: 'pk-login-1',
          options: {
            challenge: Buffer.from('login-challenge-32-bytes-0000001').toString('base64url'),
            rpId: 'localhost',
            timeout: 60000,
            userVerification: 'preferred',
          },
        }),
      );
      return;
    }
    if (u.pathname === '/v1/auth/passkeys/login/verify' && req.method === 'POST') {
      const body = await readJsonBody(req);
      assert.ok(body.credential?.response?.signature, 'Expected WebAuthn assertion signature');
      passkeyLogins += 1;
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          token: userToken,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          user: {sub: 'email:alice', email: 'alice@example.org', name: 'Alice Example', is_admin: false},
          has_passkeys: true,
        }),
      );
      return;
    }
    if (u.pathname === '/v1/recordings') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({items: [], next_cursor: null}));
      return;
    }
    if (u.pathname === '/v1/calendar' || u.pathname === '/v1/calendar/connections') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({events: [], connections: []}));
      return;
    }
    if (u.pathname === '/v1/glossary') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          can_edit_global: false,
          has_personal_scope: true,
          default_scope: 'personal',
          global_entries: [],
          personal_entries: [],
          effective_count: 0,
        }),
      );
      return;
    }
    if (u.pathname === '/v1/templates') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({items: []}));
      return;
    }
    if (u.pathname === '/v1/mcp/grants') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({endpoint: 'http://localhost/mcp', grants: []}));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as {port: number}).port;
  const baseUrl = `http://localhost:${port}`;

  const browser = await chromium.launch({headless: true});
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    // Attach a real Chromium CDP Virtual CTAP2/WebAuthn authenticator!
    const cdp = await context.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    const {authenticatorId} = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });

    // 1. Email OTP 2-step flow -> Step 2 auto-focus, sessionStorage restore, localized error, auto-submit on 6th digit
    await page.goto(`${baseUrl}/ui`, {waitUntil: 'networkidle'});
    await page.locator('[data-testid="email-auth-input"] input').fill('alice@example.org');
    await page.locator('[data-testid="email-auth-send-btn"] button').click();
    const codeInput = page.locator('[data-testid="email-auth-code-input"] input');
    await codeInput.waitFor({state: 'visible', timeout: 5000});
    await page.waitForFunction(
      () => document.activeElement?.closest('[data-testid="email-auth-code-input"]') !== null,
      undefined,
      {timeout: 3000},
    );

    // Reloading in Step 2 (simulating mobile OS tab eviction while checking Mail) preserves Step 2 via sessionStorage.
    await page.reload({waitUntil: 'networkidle'});
    await codeInput.waitFor({state: 'visible', timeout: 5000});

    // Wrong OTP shows localized German error and sets aria-invalid="true".
    await codeInput.fill('000000');
    await page.waitForFunction(
      () => document.querySelector('[data-testid="email-auth-code-input"] input')?.getAttribute('aria-invalid') === 'true',
      undefined,
      {timeout: 5000},
    );
    const bodyErr = await page.locator('[data-testid="passwordless-signin-panel"]').innerText();
    assert.ok(
      bodyErr.includes('ungültig oder abgelaufen'),
      `Expected localized German OTP error, got: ${bodyErr}`,
    );

    await codeInput.fill('482917');
    await page.waitForFunction(() => Boolean(localStorage.getItem('meet_api_token')), undefined, {
      timeout: 5000,
    });

    // While 0/2 first-run onboarding is active, passkey upgrade banner stays deferred (no stacked banners).
    const onboarding = page.locator('[data-testid="onboarding-first-run"]');
    await onboarding.waitFor({state: 'visible', timeout: 5000});
    const upgradeBanner = page.locator('[data-testid="passkey-upgrade-banner"]');
    assert.equal(await upgradeBanner.count(), 0, 'Passkey upgrade banner must wait while 0/2 onboarding is active');

    // Once onboarding is dismissed, the calm neutral passkey upgrade strip appears!
    await onboarding.getByRole('button', {name: /Ausblenden/i}).click();
    await upgradeBanner.waitFor({state: 'visible', timeout: 5000});

    // 2. Click "Passkey speichern" in the upgrade strip -> real CTAP2 credential creation!
    await upgradeBanner.getByRole('button', {name: /Passkey speichern/i}).click();
    await upgradeBanner.waitFor({state: 'hidden', timeout: 5000});
    assert.equal(passkeys.length, 1, 'Expected 1 passkey registered via virtual CTAP2 authenticator');

    // 3. Sign out via localStorage reset and sign back in with 1-click Passkey button
    // even if the user typed an unrelated email into the input field first.
    await cdp.send('WebAuthn.setAutomaticPresenceSimulation', {authenticatorId, enabled: false});
    await page.evaluate(() => localStorage.removeItem('meet_api_token'));
    await page.reload({waitUntil: 'networkidle'});
    await page.locator('[data-testid="email-auth-input"] input').fill('typo@other.org');
    const passkeyBtn = page.locator('[data-testid="passkey-login-btn"] button');
    await passkeyBtn.waitFor({state: 'visible', timeout: 5000});
    await cdp.send('WebAuthn.setAutomaticPresenceSimulation', {authenticatorId, enabled: true});
    await passkeyBtn.click();
    await page.waitForFunction(() => Boolean(localStorage.getItem('meet_api_token')), undefined, {
      timeout: 5000,
    });
    assert.equal(passkeyLogins, 1, 'Expected 1 WebAuthn passkey login assertion');

    // 4. Magic link /auth/email#c=...&t=... auto-verifies via POST and strips fragment!
    await cdp.send('WebAuthn.setAutomaticPresenceSimulation', {authenticatorId, enabled: false});
    await page.evaluate(() => localStorage.removeItem('meet_api_token'));
    await page.goto(`${baseUrl}/auth/email#c=${magicChallengeId}&t=magic-secret-token`, {
      waitUntil: 'networkidle',
    });
    await page.waitForFunction(() => Boolean(localStorage.getItem('meet_api_token')), undefined, {
      timeout: 5000,
    });
    assert.equal(magicVerified, true, 'Expected magic link fragment to verify via POST');
    assert.equal(new URL(page.url()).pathname, '/ui', 'Expected /auth/email URL to be replaced with /ui');
    assert.ok(!page.url().includes('magic-secret-token'), 'Magic link secret must be cleared from URL');
  } finally {
    await browser.close();
    server.close();
  }
});
