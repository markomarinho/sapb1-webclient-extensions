import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { HouseBankAccount } from '@b1-recon/shared';
import { buildApp } from '../src/app.js';
import { LiveHanaReadRepository } from '../src/b1/hanaReadRepository.js';
import { LiveServiceLayerClient } from '../src/b1/serviceLayerClient.js';

const IBAN_1 = 'PT50001000001111111111140';
const IBAN_7 = 'PT50003500002222222222291';
const IBAN_UNKNOWN = 'PT50003500000001234567820';
const DEMO_IBAN = 'PT50003506510008432190079';

const bank = (id: string, iban: string): HouseBankAccount => ({
  id,
  bankCode: iban.slice(4, 8),
  bankName: id,
  accountLabel: id,
  iban,
  accountNumber: iban.slice(12, 23),
  glAccountCode: '121',
  glAccountName: 'Bank',
  currency: 'EUR',
  defaultFormat: 'MT940',
});

function request(url: string, iban: string, houseBankId?: string) {
  const boundary = '----B1DraftBoundary';
  const statement = [
    ':20:1',
    `:25:${iban}`,
    ':28C:1/1',
    ':60F:C261204EUR100,00',
    ':61:261204C25,00N004//TRF',
    ':86:TRF CLIENTE',
    ':62F:C261204EUR125,00',
  ].join('\n');
  const field = houseBankId
    ? [`--${boundary}`, 'Content-Disposition: form-data; name="houseBankId"', '', houseBankId]
    : [];
  return {
    method: 'POST' as const,
    url,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: [
      ...field,
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="a.mt940"',
      'Content-Type: text/plain',
      '',
      statement,
      `--${boundary}--`,
      '',
    ].join('\r\n'),
  };
}

describe('Draft bank statement export picks the SAP account safely in live mode', () => {
  it('uses only an exact account and otherwise sends nothing to SAP', async (t) => {
    t.mock.method(LiveHanaReadRepository.prototype, 'getHouseBanks', async () => [
      bank('hb-1', IBAN_1),
      bank('hb-7', IBAN_7),
    ]);
    t.mock.method(LiveHanaReadRepository.prototype, 'getBusinessPartners', async () => []);
    t.mock.method(LiveServiceLayerClient.prototype, 'resolveSessionUser', async () => 'maria');
    const create = t.mock.method(
      LiveServiceLayerClient.prototype,
      'createDraftBankStatement',
      async () => ({ internalNumber: 1, status: 'bssDraft' })
    );
    const ctx = await buildApp({ B1_MODE: 'live', SQLITE_DB_PATH: ':memory:' });
    const url = '/api/statements/export-draft';
    try {
      assert.deepEqual(ctx.repo.listHouseBanks(), [], 'demo accounts are hidden in live mode');

      for (const req of [
        request(url, IBAN_UNKNOWN), // same bank as hb-7, other account
        request(url, DEMO_IBAN),
        request(url, IBAN_7, 'hb-1'), // chosen account contradicts the IBAN
        request(url, IBAN_7, 'hb-mt940-main'),
        request(url, IBAN_7, 'hb-99'),
      ]) {
        const res = await ctx.app.inject(req);
        assert.equal(res.statusCode, 400);
      }
      assert.equal(create.mock.callCount(), 0);

      for (const req of [request(url, IBAN_7), request(url, IBAN_7, 'hb-7')]) {
        const res = await ctx.app.inject(req);
        assert.equal(res.statusCode, 200);
      }
      const keys = create.mock.calls.map((c) => (c.arguments as unknown[])[0] as { bankAccountKey: number });
      assert.deepEqual(keys.map((k) => k.bankAccountKey), [7, 7]);

      const samples = await ctx.app.inject({ method: 'POST', url: '/api/statements/import-samples' });
      assert.equal(samples.statusCode, 400);
    } finally {
      await ctx.app.close();
    }
  });
});
