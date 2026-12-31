import assert from 'node:assert/strict';
import { errorPage, languageOf, loginPage } from '../../src/oauth/pages.ts';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp, type App, type DiagEntry } from '../../src/app.ts';
import { createCore } from '../../src/core/core.ts';
import { OAuthServer } from '../../src/oauth/server.ts';
import { OAuthStore } from '../../src/oauth/store.ts';
import { makeTree, MODERN, rpcMessage, tempDir } from '../helpers.ts';

const PUBLIC = 'https://mcp.example.com';
const SECOND = 'https://second.example.net';
const PASSWORD = 'correct horse battery staple';
const REDIRECT = 'https://client.example/callback';

interface Setup {
  app: App;
  log: DiagEntry[];
  stateFile: string;
  restart(): Promise<App>;
}

async function setup(t: TestContext, ttl: { access?: number; refresh?: number } = {}): Promise<Setup> {
  const root = await tempDir(t);
  await makeTree(root, [
    { path: 'ws/a/file.txt', text: 'in a\n' },
    { path: 'ws/b/file.txt', text: 'in b\n' },
  ]);
  const stateFile = path.join(root, 'state', 'oauth-state.json');
  const log: DiagEntry[] = [];
  const start = async () => {
    const core = await createCore({ workspaces: [{ name: 'ws', path: path.join(root, 'ws') }], stateFile: path.join(root, 'state', 'owners.json') });
    const oauth = new OAuthServer({
      store: await OAuthStore.open(stateFile),
      password: PASSWORD,
      ...(ttl.access ? { accessTokenTtlSeconds: ttl.access } : {}),
      ...(ttl.refresh ? { refreshTokenTtlSeconds: ttl.refresh } : {}),
    });
    return createApp({ core, oauth, publicUrls: [PUBLIC, SECOND], diag: (entry) => log.push(entry) });
  };
  return { app: await start(), log, stateFile, restart: start };
}

interface Options {
  base?: string;
  headers?: Record<string, string>;
  form?: Record<string, string>;
  json?: unknown;
}

/** Send a request the way a client on the internet would: to the public address, through the tunnel's Host header. */
function send(app: App, method: string, pathAndQuery: string, options: Options = {}): Promise<Response> {
  const base = options.base ?? PUBLIC;
  const headers: Record<string, string> = { host: new URL(base).host, ...options.headers };
  let body: string | undefined;
  if (options.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(options.form).toString();
  } else if (options.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.json);
  }
  return app.fetch(new Request(`${base}${pathAndQuery}`, { method, headers, ...(body === undefined ? {} : { body }) }));
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

async function register(app: App, metadata: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const response = await send(app, 'POST', '/oauth/register', {
    json: { redirect_uris: [REDIRECT], client_name: 'Test Client', ...metadata },
  });
  assert.equal(response.status, 201, await response.clone().text());
  return response.json() as Promise<Record<string, any>>;
}

interface AuthorizeOptions {
  password?: string;
  resource?: string | null;
  state?: string;
  base?: string;
}

/** Fill in the login form. Returns the response to the form post. */
function login(app: App, clientId: string, challenge: string, options: AuthorizeOptions = {}): Promise<Response> {
  const form: Record<string, string> = {
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: options.state ?? 'xyz',
    password: options.password ?? PASSWORD,
  };
  if (options.resource !== null) form.resource = options.resource ?? `${options.base ?? PUBLIC}/mcp`;
  return send(app, 'POST', '/oauth/authorize', { form, ...(options.base ? { base: options.base } : {}) });
}

function codeFrom(response: Response): string {
  assert.equal(response.status, 302);
  const location = new URL(response.headers.get('location')!);
  assert.equal(`${location.origin}${location.pathname}`, REDIRECT);
  return location.searchParams.get('code')!;
}

function exchange(app: App, form: Record<string, string>, options: Options = {}): Promise<Response> {
  return send(app, 'POST', '/oauth/token', { form, ...options });
}

/** Register, log in and exchange the code: everything a client does to get tokens. */
async function connect(app: App, base = PUBLIC): Promise<{ clientId: string; access: string; refresh: string }> {
  const client = await register(app);
  const { verifier, challenge } = pkce();
  const code = codeFrom(await login(app, client.client_id, challenge, { base }));
  const response = await exchange(
    app,
    { grant_type: 'authorization_code', client_id: client.client_id, code, code_verifier: verifier, redirect_uri: REDIRECT, resource: `${base}/mcp` },
    { base },
  );
  assert.equal(response.status, 200, await response.clone().text());
  const tokens = (await response.json()) as Record<string, any>;
  return { clientId: client.client_id, access: tokens.access_token, refresh: tokens.refresh_token };
}

function callTool(app: App, token: string | null, name: string, args: object = {}, base = PUBLIC): Promise<Response> {
  return send(app, 'POST', '/mcp', {
    base,
    headers: {
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MODERN,
      'mcp-method': 'tools/call',
      'mcp-name': name,
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    json: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MODERN,
          'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    },
  });
}

async function toolData(app: App, token: string, name: string, args: object = {}, base = PUBLIC): Promise<any> {
  const response = await callTool(app, token, name, args, base);
  assert.equal(response.status, 200);
  return (await rpcMessage(response)).result.structuredContent;
}

test('a client discovers how to log in from the 401', async (t) => {
  const { app } = await setup(t);
  for (const method of ['GET', 'HEAD', 'POST']) {
    const response = await send(app, method, '/mcp');
    assert.equal(response.status, 401, method);
    assert.equal(
      response.headers.get('www-authenticate'),
      `Bearer realm="webcoding-harness", resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource"`,
    );
  }
  const resource = await (await send(app, 'GET', '/.well-known/oauth-protected-resource')).json();
  assert.deepEqual(resource, {
    resource: `${PUBLIC}/mcp`,
    authorization_servers: [PUBLIC],
    bearer_methods_supported: ['header'],
    scopes_supported: ['mcp', 'offline_access'],
  });
  assert.deepEqual(await (await send(app, 'GET', '/.well-known/oauth-protected-resource/mcp')).json(), resource);

  const server = (await (await send(app, 'GET', '/.well-known/oauth-authorization-server')).json()) as Record<string, unknown>;
  assert.equal(server.issuer, PUBLIC);
  assert.equal(server.authorization_endpoint, `${PUBLIC}/oauth/authorize`);
  assert.equal(server.token_endpoint, `${PUBLIC}/oauth/token`);
  assert.equal(server.registration_endpoint, `${PUBLIC}/oauth/register`);
  assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
});

test('token aliases exchange codes through the same handler and log only the path', async (t) => {
  const { app, log } = await setup(t);
  const client = await register(app);
  for (const route of ['/mcp/oauth/token', '/oauth/token/', '/token']) {
    const { verifier, challenge } = pkce();
    const code = codeFrom(await login(app, client.client_id, challenge));
    const form = { grant_type: 'authorization_code', client_id: client.client_id, code, code_verifier: verifier, redirect_uri: REDIRECT };
    const response = await send(app, 'POST', `${route}?secret=diagnostic-query-secret`, { form });
    assert.equal(response.status, 200, await response.clone().text());
    const tokens = await response.json() as { access_token: string };
    assert.equal(log.at(-1)?.pathname, route);
    assert.equal(log.at(-1)?.status, 200);
    const replay = await send(app, 'POST', '/oauth/token', { form });
    assert.equal(replay.status, 400);
    const serialized = JSON.stringify(log);
    for (const secret of [code, verifier, tokens.access_token, PASSWORD, 'diagnostic-query-secret']) {
      assert.ok(!serialized.includes(secret));
    }
    assert.equal((await send(app, 'GET', route)).status, 405);
  }
  assert.equal((await send(app, 'POST', '/unknown/token', { form: {} })).status, 404);
  assert.equal(log.at(-1)?.pathname, '/unknown/token');
  assert.equal(log.at(-1)?.status, 404);
});

test('the whole flow: register, log in, exchange the code, call a tool', async (t) => {
  const { app, log } = await setup(t);
  const client = await register(app);
  assert.equal(client.token_endpoint_auth_method, 'none');
  assert.equal(client.client_secret, undefined);

  const { verifier, challenge } = pkce();
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'opaque state & more',
    resource: `${PUBLIC}/mcp`,
  });
  const page = await send(app, 'GET', `/oauth/authorize?${query}`);
  assert.equal(page.status, 200);
  const pageText = await page.text();
  assert.match(pageText, /<strong>Test Client<\/strong> wants to read, edit and run code here/);
  assert.match(pageText, /sent back to <code>client\.example<\/code>/);
  assert.match(pageText, /name="state" value="opaque state &amp; more"/);
  const csp = page.headers.get('content-security-policy')!;
  assert.match(csp, /default-src 'none'/);
  assert.ok(!csp.includes('form-action'), 'form-action would block the redirect back to the client');
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal(page.headers.get('cache-control'), 'no-store');

  const wrong = await login(app, client.client_id, challenge, { password: 'not the password' });
  assert.equal(wrong.status, 401);
  assert.match(await wrong.text(), /Wrong password\./);

  const redirect = await login(app, client.client_id, challenge, { state: 'opaque state & more' });
  assert.equal(new URL(redirect.headers.get('location')!).searchParams.get('state'), 'opaque state & more');
  const code = codeFrom(redirect);

  const tokenResponse = await exchange(app, {
    grant_type: 'authorization_code',
    client_id: client.client_id,
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT,
    resource: `${PUBLIC}/mcp`,
  });
  assert.equal(tokenResponse.status, 200);
  assert.equal(tokenResponse.headers.get('cache-control'), 'no-store');
  const tokens = (await tokenResponse.json()) as Record<string, any>;
  assert.equal(tokens.token_type, 'Bearer');
  assert.equal(tokens.expires_in, 86400);
  assert.match(tokens.access_token, /^wch_at_/);
  assert.match(tokens.refresh_token, /^wch_rt_/);

  const info = await toolData(app, tokens.access_token, 'server_info');
  assert.equal(info.authenticated, true);
  assert.equal(info.default_cwd_scope, 'oauth_owner_workspace');
  const entry = log.at(-1)!;
  assert.equal(entry.status, 200);
  assert.equal(entry.client, client.client_id.slice(0, 8));
  assert.ok(!JSON.stringify(log).includes(tokens.access_token), 'the token is never logged');
});

test('a tool call needs a valid token in the Authorization header', async (t) => {
  const { app } = await setup(t);
  const { access } = await connect(app);
  assert.equal((await callTool(app, null, 'server_info')).status, 401);
  assert.equal((await callTool(app, 'wch_at_made-up-token', 'server_info')).status, 401);
  assert.equal((await callTool(app, access.slice(0, -1), 'server_info')).status, 401);
  assert.equal((await send(app, 'POST', `/mcp?access_token=${access}`)).status, 401, 'a token in the URL is not accepted');
  const lowercase = await send(app, 'GET', '/mcp', { headers: { authorization: `bearer ${access}` } });
  assert.notEqual(lowercase.status, 401, 'the scheme name is case-insensitive');
});

test('each client is its own caller', async (t) => {
  const { app } = await setup(t);
  const first = await connect(app);
  const second = await connect(app);
  await toolData(app, first.access, 'set_default_cwd', { path: 'a' });
  await toolData(app, second.access, 'set_default_cwd', { path: 'b' });
  const read = async (token: string) => (await toolData(app, token, 'read_file', { path: 'file.txt' })).content;
  assert.equal(await read(first.access), 'in a\n');
  assert.equal(await read(second.access), 'in b\n');
});

test('an authorization code works once, and only with the secret that started the login', async (t) => {
  const { app } = await setup(t);
  const client = await register(app);
  const { verifier, challenge } = pkce();
  const request = (code: string, codeVerifier: string) =>
    exchange(app, { grant_type: 'authorization_code', client_id: client.client_id, code, code_verifier: codeVerifier });

  const stolen = codeFrom(await login(app, client.client_id, challenge));
  const withoutVerifier = await request(stolen, pkce().verifier);
  assert.equal(withoutVerifier.status, 400);
  assert.equal(((await withoutVerifier.json()) as any).error_description, 'PKCE verification failed');
  assert.equal((await request(stolen, verifier)).status, 400, 'a failed attempt uses the code up');

  const code = codeFrom(await login(app, client.client_id, challenge));
  assert.equal((await request(code, verifier)).status, 200);
  const again = await request(code, verifier);
  assert.equal(again.status, 400);
  assert.deepEqual(await again.json(), { error: 'invalid_grant', error_description: 'Unknown, expired, or already-used authorization code' });

  const other = await register(app);
  const forOther = codeFrom(await login(app, client.client_id, challenge));
  const crossed = await exchange(app, { grant_type: 'authorization_code', client_id: other.client_id, code: forOther, code_verifier: verifier });
  assert.equal(((await crossed.json()) as any).error_description, 'client_id mismatch');
});

test('an authorization code expires', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { app } = await setup(t);
  const client = await register(app);
  const { verifier, challenge } = pkce();
  const code = codeFrom(await login(app, client.client_id, challenge));
  t.mock.timers.tick(301_000);
  const late = await exchange(app, { grant_type: 'authorization_code', client_id: client.client_id, code, code_verifier: verifier });
  assert.equal(late.status, 400);
});

test('the resource parameter may be left out, but may not name another server', async (t) => {
  const { app } = await setup(t);
  const client = await register(app);

  // Left out at both steps: the token is for this server's MCP endpoint.
  const first = pkce();
  const code = codeFrom(await login(app, client.client_id, first.challenge, { resource: null }));
  const bare = await exchange(app, { grant_type: 'authorization_code', client_id: client.client_id, code, code_verifier: first.verifier });
  assert.equal(bare.status, 200);
  assert.equal((await callTool(app, ((await bare.json()) as any).access_token, 'server_info')).status, 200);

  // The base URL and a trailing slash are the same server.
  for (const resource of [PUBLIC, `${PUBLIC}/`, `${PUBLIC}/mcp/`]) {
    assert.equal((await login(app, client.client_id, pkce().challenge, { resource })).status, 302, resource);
  }

  // Another server's name is refused at both steps.
  const elsewhere = await login(app, client.client_id, pkce().challenge, { resource: 'https://other.example/mcp' });
  assert.equal(elsewhere.status, 400);
  assert.match(await elsewhere.text(), /different server/);
  const second = pkce();
  const code2 = codeFrom(await login(app, client.client_id, second.challenge));
  const wrongTarget = await exchange(app, {
    grant_type: 'authorization_code',
    client_id: client.client_id,
    code: code2,
    code_verifier: second.verifier,
    resource: 'https://other.example/mcp',
  });
  assert.equal(((await wrongTarget.json()) as any).error, 'invalid_target');
});

test('a bad authorization request shows an error page and never redirects', async (t) => {
  const { app } = await setup(t);
  const client = await register(app);
  const base = { response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: pkce().challenge, code_challenge_method: 'S256' };
  const page = async (overrides: Record<string, string>) => {
    const response = await send(app, 'GET', `/oauth/authorize?${new URLSearchParams({ ...base, ...overrides })}`);
    assert.equal(response.headers.get('location'), null);
    return { status: response.status, text: await response.text() };
  };
  assert.match((await page({ client_id: 'nobody' })).text, /not registered with this server/);
  assert.match((await page({ redirect_uri: 'https://evil.example/steal' })).text, /return address is not one the application registered/);
  assert.match((await page({ code_challenge_method: 'plain' })).text, /valid PKCE challenge/);
  assert.match((await page({ code_challenge: 'short' })).text, /valid PKCE challenge/);
  assert.match((await page({ response_type: 'token' })).text, /unsupported flow/);
  assert.equal((await page({ client_id: 'nobody' })).status, 400);
  const escaped = await page({ client_id: '<script>alert(1)</script>' });
  assert.ok(!escaped.text.includes('<script>alert(1)</script>'));
  // The same checks guard the form post, where the fields could have been edited.
  const tampered = await send(app, 'POST', '/oauth/authorize', {
    form: { ...base, redirect_uri: 'https://evil.example/steal', password: PASSWORD },
  });
  assert.equal(tampered.status, 400);
  assert.equal(tampered.headers.get('location'), null);
});

test('guessing the password locks the login', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { app } = await setup(t);
  const client = await register(app);
  const attempt = (password: string) => login(app, client.client_id, pkce().challenge, { password });
  for (let index = 0; index < 5; index += 1) {
    assert.equal((await attempt(`guess ${index}`)).status, 401);
  }
  const locked = await attempt(PASSWORD);
  assert.equal(locked.status, 429, 'even the right password is refused while locked');
  assert.match(await locked.text(), /Too many wrong passwords\. Try again in \d+ seconds\./);
  t.mock.timers.tick(31_000);
  assert.equal((await attempt(PASSWORD)).status, 302, 'the lock lifts');
  assert.equal((await attempt('wrong again')).status, 401, 'and a success resets the count');
});

test('a refresh token is rotated, and reusing an old one cuts the client off', async (t) => {
  const { app } = await setup(t);
  const { clientId, access, refresh } = await connect(app);
  const renew = (token: string, extra: Record<string, string> = {}) =>
    exchange(app, { grant_type: 'refresh_token', client_id: clientId, refresh_token: token, ...extra });

  const renewed = await renew(refresh);
  assert.equal(renewed.status, 200);
  const next = (await renewed.json()) as Record<string, any>;
  assert.notEqual(next.refresh_token, refresh);
  assert.notEqual(next.access_token, access);
  assert.equal((await callTool(app, next.access_token, 'server_info')).status, 200);
  assert.equal((await callTool(app, access, 'server_info')).status, 200, 'the earlier access token lives out its own time');

  // Someone replays the first refresh token: it was already used, so the whole line of tokens is revoked.
  const replay = await renew(refresh);
  assert.equal(replay.status, 400);
  assert.equal(((await replay.json()) as any).error, 'invalid_grant');
  assert.equal((await renew(next.refresh_token)).status, 400, 'the legitimate successor no longer works either');

  const other = await connect(app);
  assert.equal((await renew(other.refresh)).status, 400, "another client's refresh token is not accepted");
  assert.equal((await renew(other.refresh, { resource: 'https://other.example/mcp' })).status, 400);
});

test('refreshing works without naming the resource', async (t) => {
  const { app } = await setup(t);
  const { clientId, refresh } = await connect(app);
  const renewed = await exchange(app, { grant_type: 'refresh_token', client_id: clientId, refresh_token: refresh });
  assert.equal(renewed.status, 200);
  assert.equal((await callTool(app, ((await renewed.json()) as any).access_token, 'server_info')).status, 200);
});

test('tokens expire', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { app } = await setup(t, { access: 3600, refresh: 7200 });
  const { clientId, access, refresh } = await connect(app);
  t.mock.timers.tick(3_599_000);
  assert.equal((await callTool(app, access, 'server_info')).status, 200);
  t.mock.timers.tick(2_000);
  assert.equal((await callTool(app, access, 'server_info')).status, 401);
  const renewed = await exchange(app, { grant_type: 'refresh_token', client_id: clientId, refresh_token: refresh });
  assert.equal(renewed.status, 200, 'the refresh token outlives the access token');
  t.mock.timers.tick(7_300_000);
  const { refresh_token: late } = (await renewed.json()) as Record<string, any>;
  assert.equal((await exchange(app, { grant_type: 'refresh_token', client_id: clientId, refresh_token: late })).status, 400);
});

test('logins survive a restart, and the state file holds no usable token', async (t) => {
  const { app, stateFile, restart } = await setup(t);
  const { clientId, access, refresh } = await connect(app);
  const saved = await readFile(stateFile, 'utf8');
  assert.ok(!saved.includes(access) && !saved.includes(refresh) && !saved.includes(PASSWORD));
  assert.ok(saved.includes(clientId));

  const restarted = await restart();
  assert.equal((await callTool(restarted, access, 'server_info')).status, 200);
  const renewed = await exchange(restarted, { grant_type: 'refresh_token', client_id: clientId, refresh_token: refresh });
  assert.equal(renewed.status, 200);
});

test('a client that registered with a secret must present it', async (t) => {
  const { app } = await setup(t);
  const client = await register(app, { token_endpoint_auth_method: 'client_secret_post' });
  assert.ok(client.client_secret.length >= 32);
  const start = async () => {
    const { verifier, challenge } = pkce();
    return { verifier, code: codeFrom(await login(app, client.client_id, challenge)) };
  };
  const form = (code: string, verifier: string) => ({ grant_type: 'authorization_code', client_id: client.client_id, code, code_verifier: verifier });

  const a = await start();
  const noSecret = await exchange(app, form(a.code, a.verifier));
  assert.equal(noSecret.status, 401);
  assert.equal(((await noSecret.json()) as any).error, 'invalid_client');

  const b = await start();
  assert.equal((await exchange(app, { ...form(b.code, b.verifier), client_secret: 'wrong' })).status, 401);
  const c = await start();
  assert.equal((await exchange(app, { ...form(c.code, c.verifier), client_secret: client.client_secret })).status, 200);

  const basicClient = await register(app, { token_endpoint_auth_method: 'client_secret_basic' });
  const { verifier, challenge } = pkce();
  const code = codeFrom(await login(app, basicClient.client_id, challenge));
  const basic = Buffer.from(`${basicClient.client_id}:${basicClient.client_secret}`).toString('base64');
  const viaHeader = await exchange(
    app,
    { grant_type: 'authorization_code', code, code_verifier: verifier },
    { headers: { authorization: `Basic ${basic}` } },
  );
  assert.equal(viaHeader.status, 200);
});

test('registration checks where codes may be sent', async (t) => {
  const { app } = await setup(t);
  const attempt = async (redirectUris: unknown) => {
    const response = await send(app, 'POST', '/oauth/register', { json: { redirect_uris: redirectUris } });
    return response.status === 201 ? 'accepted' : ((await response.json()) as any).error_description;
  };
  assert.equal(await attempt(['https://app.example/cb']), 'accepted');
  assert.equal(await attempt(['http://localhost:3000/cb']), 'accepted');
  assert.equal(await attempt(['http://127.0.0.1/cb']), 'accepted');
  assert.match(await attempt(['http://app.example/cb']), /HTTP redirect_uri is allowed only for loopback hosts/);
  assert.match(await attempt(['https://app.example/cb#fragment']), /without a fragment/);
  assert.match(await attempt(['https://user:pw@app.example/cb']), /must not contain user information/);
  assert.match(await attempt(['javascript:alert(1)']), /must use HTTPS or loopback HTTP/);
  assert.match(await attempt(['not a url']), /absolute URI/);
  assert.match(await attempt([]), /between 1 and 10 entries/);
  assert.match(await attempt('https://app.example/cb'), /between 1 and 10 entries/);
  assert.match(await attempt(['https://a.example/cb', 'https://a.example/cb']), /must be unique/);
  const notJson = await send(app, 'POST', '/oauth/register', { form: { redirect_uris: REDIRECT } });
  assert.equal(notJson.status, 400);
});

test('the server answers under each of its public names, and a token works on all of them', async (t) => {
  const { app } = await setup(t);
  const metadata = (await (await send(app, 'GET', '/.well-known/oauth-protected-resource', { base: SECOND })).json()) as any;
  assert.equal(metadata.resource, `${SECOND}/mcp`);
  assert.deepEqual(metadata.authorization_servers, [SECOND]);

  const viaSecond = await connect(app, SECOND);
  assert.equal((await callTool(app, viaSecond.access, 'server_info', {}, SECOND)).status, 200);
  assert.equal((await callTool(app, viaSecond.access, 'server_info', {}, PUBLIC)).status, 200);

  const unknownHost = await send(app, 'GET', '/.well-known/oauth-protected-resource', { base: 'https://attacker.example' });
  assert.equal(unknownHost.status, 403);
  assert.equal((await callTool(app, viaSecond.access, 'server_info', {}, 'https://attacker.example')).status, 403);
});

test('without a login configured the OAuth routes do not exist', async (t) => {
  const root = await tempDir(t);
  const core = await createCore({ workspaces: [{ name: 'ws', path: root }], stateFile: null });
  const app = createApp({ core });
  for (const route of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server', '/oauth/authorize', '/oauth/token']) {
    const response = await app.fetch(new Request(`http://localhost${route}`, { headers: { host: 'localhost' } }));
    assert.equal(response.status, 404, route);
  }
});

test("the login page speaks the browser's first language, and escapes the client's name in each", () => {
  const asks = (header?: string) => languageOf(new Request('http://x/', header ? { headers: { 'accept-language': header } } : {}));
  assert.equal(asks('zh-TW,zh;q=0.9,en;q=0.8'), 'zh-TW');
  assert.equal(asks('en-US,en;q=0.9,zh-TW;q=0.8'), 'en', 'Chinese is only the second choice');
  assert.equal(asks(), 'en');
  const fields = { client_id: 'c', redirect_uri: 'https://a.example/back', code_challenge: 'c', code_challenge_method: 'S256', state: '', resource: '' };
  assert.match(loginPage(fields, 'ChatGPT', 'n', 'zh-TW'), /<html lang="zh-TW">.*ChatGPT<\/strong> 想透過.*a\.example/s);
  assert.match(loginPage(fields, 'ChatGPT', 'n', 'en'), /ChatGPT<\/strong> wants to read.*Copy login password/s);
  for (const language of ['en', 'zh-TW'] as const) {
    assert.doesNotMatch(loginPage(fields, '<i>{0}{1}</i>', 'n', language), /<i>/);
    assert.doesNotMatch(errorPage('<i>', language), /<i>/);
  }
});
