import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import type { AppConfig } from '../src/config/env.js';

const RULE = { name: 'Fees', direction: 'DEBIT', keywordsPattern: 'FEE', glAccountCode: '622701', glAccountName: 'Fees' };

/** Fake SAP endpoint: accepts one cookie for GetCurrentUser and any technical login. */
async function fakeSap(validCookie: string, otherCompanyCookie = '') {
  const server = http.createServer((req, res) => {
    if (req.url === '/b1s/v1/Login') {
      res.setHeader('set-cookie', 'B1SESSION=tech').end('{}');
    } else if (
      req.url === '/b1s/v1/UsersService_GetCurrentUser' &&
      [validCookie, otherCompanyCookie].includes(req.headers.cookie ?? '-')
    ) {
      res.end(JSON.stringify({ UserCode: 'maria' }));
    } else if (req.url === '/b1s/v1/CompanyService_GetCompanyInfo') {
      const CompanyName = req.headers.cookie === otherCompanyCookie ? 'Test Company' : 'Main Company';
      res.end(JSON.stringify({ CompanyName }));
    } else {
      res.statusCode = 401;
      res.end('{}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

describe('The API requires a verified SAP B1 session in live mode', () => {
  let sl: Awaited<ReturnType<typeof fakeSap>>;
  let webClient: Awaited<ReturnType<typeof fakeSap>>;

  before(async () => {
    sl = await fakeSap('B1SESSION=good');
    webClient = await fakeSap('SESSION=good', 'SESSION=other-company');
  });
  after(() => {
    sl.server.close();
    webClient.server.close();
  });

  const live = (extra: Partial<AppConfig> = {}) =>
    buildApp({
      B1_MODE: 'live',
      SQLITE_DB_PATH: ':memory:',
      B1_SERVICE_LAYER_URL: `${sl.url}/b1s/v1`,
      B1_WEBCLIENT_URL: webClient.url,
      B1_TECH_USER: 'tech',
      B1_TECH_PASSWORD: 'x',
      B1_ALLOW_SESSIONLESS_ACCESS: false,
      ...extra,
    });

  it('rejects every route without a session, even with a technical user configured', async () => {
    const ctx = await live();
    try {
      const routes = [
        ['GET', '/api/settings/connection'],
        ['GET', '/api/dashboard'],
        ['GET', '/api/lines'],
        ['GET', '/api/b1/candidates'],
        ['GET', '/api/b1/business-partners'],
        ['GET', '/api/gl-rules'],
        ['GET', '/api/audit-logs'],
        ['POST', '/api/statements/preview'],
        ['POST', '/api/settings/test-connection'],
        ['POST', '/api/settings/connection'],
        ['POST', '/api/gl-rules'],
        ['DELETE', '/api/gl-rules/x'],
        ['POST', '/api/statements/import'],
        ['DELETE', '/api/statements'],
        ['POST', '/api/statements/import-samples'],
        ['POST', '/api/statements/export-draft'],
        ['POST', '/api/reconciliations/x/ignore'],
        ['POST', '/api/reconciliations/x/reopen'],
        ['POST', '/api/b1/business-partners/save-bank-info'],
      ] as const;
      for (const [method, url] of routes) {
        for (const cookie of [undefined, 'B1SESSION=forged', 'SESSION=forged', 'XB1SESSION=good']) {
          const res = await ctx.app.inject({
            method,
            url,
            headers: { 'x-b1-user': 'manager', ...(cookie ? { cookie } : {}) },
          });
          assert.equal(res.statusCode, 401, `${method} ${url} with ${cookie}`);
        }
      }
    } finally {
      await ctx.app.close();
    }
  });

  it('keeps the health check open and allows reads with a valid session', async () => {
    const ctx = await live();
    try {
      const health = await ctx.app.inject({ method: 'GET', url: '/api/health' });
      assert.equal(health.statusCode, 200);
      const headers = { cookie: 'SESSION=good' };
      for (let i = 0; i < 2; i++) {
        const read = await ctx.app.inject({ method: 'GET', url: '/api/gl-rules', headers });
        assert.equal(read.statusCode, 200);
      }
      const forged = await ctx.app.inject({
        method: 'GET',
        url: '/api/gl-rules',
        headers: { cookie: 'SESSION=forged' },
      });
      assert.equal(forged.statusCode, 401);
    } finally {
      await ctx.app.close();
    }
  });

  it('accepts Web Client and Service Layer sessions and audits the real user', async () => {
    const ctx = await live();
    try {
      for (const cookie of ['SESSION=good', 'B1SESSION=good']) {
        const res = await ctx.app.inject({
          method: 'POST',
          url: '/api/gl-rules',
          headers: { cookie, 'x-b1-user': 'someone-else' },
          payload: RULE,
        });
        assert.equal(res.statusCode, 200, cookie);
        assert.equal(ctx.repo.listAuditLogs(1)[0].b1User, 'maria');
      }
    } finally {
      await ctx.app.close();
    }
  });

  it('rejects a valid session that belongs to another company', async () => {
    const ctx = await live();
    try {
      for (const method of ['GET', 'POST'] as const) {
        const res = await ctx.app.inject({
          method,
          url: '/api/gl-rules',
          headers: { cookie: 'SESSION=other-company' },
          ...(method === 'POST' ? { payload: RULE } : {}),
        });
        assert.equal(res.statusCode, 401);
        assert.match(res.json().error, /Test Company/);
      }
    } finally {
      await ctx.app.close();
    }
  });

  it('allows sessionless access only when explicitly enabled', async () => {
    const ctx = await live({ B1_ALLOW_SESSIONLESS_ACCESS: true });
    try {
      const res = await ctx.app.inject({ method: 'POST', url: '/api/gl-rules', payload: RULE });
      assert.equal(res.statusCode, 200);
    } finally {
      await ctx.app.close();
    }
  });
});
