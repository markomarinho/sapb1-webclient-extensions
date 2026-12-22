import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../src/app.js';
import { MockServiceLayerClient } from '../src/b1/serviceLayerClient.js';

const samplesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../samples');
const mt940 = fs.readFileSync(path.join(samplesDir, 'statement_2026_11.mt940'), 'utf8');
const n43 = fs.readFileSync(path.join(samplesDir, 'statement_2026_11.n43'));

async function setup() {
  const ctx = await buildApp({ B1_MODE: 'mock', SQLITE_DB_PATH: ':memory:' });
  ctx.ingestion.importStatement(Buffer.from(mt940), { fileName: 'a.mt940', b1User: 'tester' });
  ctx.ingestion.importStatement(n43, { fileName: 'b.n43', b1User: 'tester' });
  return ctx;
}

function replaceRequest(content: string) {
  const boundary = '----B1ReplaceBoundary';
  return {
    method: 'POST' as const,
    url: '/api/statements/import',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: [
      `--${boundary}`,
      'Content-Disposition: form-data; name="replaceExisting"',
      '',
      'true',
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="a.mt940"',
      'Content-Type: text/plain',
      '',
      content,
      `--${boundary}--`,
      '',
    ].join('\r\n'),
  };
}

describe('Replacing and deleting stored statements', () => {
  it('replaces only the matched house bank', async () => {
    const ctx = await setup();
    try {
      const res = await ctx.app.inject(replaceRequest(mt940));
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().importedLinesCount, 4);
      assert.equal(res.json().skippedDuplicateCount, 0);
      assert.equal(ctx.repo.listLines().length, 7);
    } finally {
      await ctx.app.close();
    }
  });

  it('keeps every stored statement when the replacement is rejected', async () => {
    const ctx = await setup();
    try {
      const before = ctx.repo.listLines().map((l) => l.id);

      const unknownBank = mt940.replace('PT50003506510008432190079', 'PT50001000001111111111140');
      assert.notEqual(unknownBank, mt940);
      const unknownRes = await ctx.app.inject(replaceRequest(unknownBank));
      assert.equal(unknownRes.statusCode, 400);

      const unbalanced = mt940.replace(/(:62F:[CD]\d{6}EUR)[\d,]+/, '$11,00');
      assert.notEqual(unbalanced, mt940);
      const unbalancedRes = await ctx.app.inject(replaceRequest(unbalanced));
      assert.equal(unbalancedRes.statusCode, 400);

      assert.deepEqual(
        ctx.repo.listLines().map((l) => l.id),
        before
      );
    } finally {
      await ctx.app.close();
    }
  });

  it('refuses to delete when the SAP session cannot be verified', async (t) => {
    const ctx = await setup();
    try {
      const failing = t.mock.method(MockServiceLayerClient.prototype, 'resolveSessionUser', async () => {
        throw new Error('Invalid session');
      });
      const denied = await ctx.app.inject({ method: 'DELETE', url: '/api/statements' });
      assert.equal(denied.statusCode, 401);
      assert.equal(ctx.repo.listLines().length, 7);

      failing.mock.restore();
      const allowed = await ctx.app.inject({ method: 'DELETE', url: '/api/statements' });
      assert.equal(allowed.statusCode, 200);
      assert.equal(allowed.json().deletedLines, 7);
    } finally {
      await ctx.app.close();
    }
  });
});
