import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { extractPortugueseMetadata } from '../src/banks/metadataExtractor.js';
import { BpMatchingIndex, normalizeBpName } from '../src/matching/bpIndex.js';

describe('CGD Metadata & SAP B1 Master Data BP Matching Index', () => {
  it('extracts CounterpartyName and CounterpartyIBAN from CGD ref//NAME//IBAN// format', () => {
    const meta = extractPortugueseMetadata(
      'FT 1001//RESTAURANTE EXEMPLO FICTICIO LDA//PT50001000001111111111140//',
      'PT50003500000001234567820'
    );
    assert.equal(meta.counterpartyName, 'RESTAURANTE EXEMPLO FICTICIO LDA');
    assert.equal(meta.counterpartyIban, 'PT50001000001111111111140');
  });

  it('matches BPs by IBAN, NIF, normalized CardName, ForeignName (CardFName), and truncated fuzzy name', () => {
    assert.equal(
      normalizeBpName('Empresa do Exemplo - Serviços Fictícios, S.A.'),
      'EMPRESA EXEMPLO SERVICOS FICTICIOS'
    );

    const bps = [
      {
        cardCode: 'C100',
        cardName: 'Empresa do Exemplo - Serviços Fictícios, S.A.',
        cardType: 'C' as const,
        nif: '501234560',
        ibans: ['PT50003500002222222222291'],
      },
      {
        cardCode: 'C200',
        cardName: 'TechLusitana Sistemas SA',
        foreignName: 'TECHLUSITANA BANK NAME',
        cardType: 'C' as const,
        nif: '509876544',
        ibans: ['PT50001800031928374650055'],
      },
    ];

    const idx = new BpMatchingIndex(bps);

    // 1. Exact IBAN
    const ibanHit = idx.match({ counterpartyIban: 'PT50001800031928374650055', direction: 'CREDIT' });
    assert.equal(ibanHit?.cardCode, 'C200');
    assert.equal(ibanHit?.method, 'EXACT_IBAN');

    // 2. Exact NIF
    const nifHit = idx.match({ counterpartyNif: '501234560', direction: 'CREDIT' });
    assert.equal(nifHit?.cardCode, 'C100');
    assert.equal(nifHit?.method, 'EXACT_NIF');

    // 3. Exact ForeignName (CardFName) searched BEFORE CardName
    const fNameHit = idx.match({ counterpartyName: 'TECHLUSITANA BANK NAME', direction: 'CREDIT' });
    assert.equal(fNameHit?.cardCode, 'C200');
    assert.equal(fNameHit?.method, 'FOREIGN_NAME_EXACT');

    // 4. Truncated fuzzy BP Name (CardName) fallback without IBAN/NIF
    const fuzzyHit = idx.match({
      counterpartyName: 'EMPRESA EXEMPLO SERVICOS FICTICIO',
      direction: 'CREDIT',
    });
    assert.equal(fuzzyHit?.cardCode, 'C100');
    assert.equal(fuzzyHit?.method, 'BP_NAME_FUZZY');
    assert.ok((fuzzyHit?.confidence ?? 0) >= 75);
  });

  it('saves IBAN (+ optional ForeignName) to BP master data and exports draft BSP', async () => {
    const ctx = await buildApp({ B1_MODE: 'mock', SQLITE_DB_PATH: ':memory:' });
    try {
      const saveRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/b1/business-partners/save-bank-info',
        payload: {
          cardCode: 'C10025',
          iban: 'PT50001800031928374650055',
          saveForeignName: true,
          foreignName: 'TECHLUSITANA',
        },
      });
      assert.equal(saveRes.statusCode, 200);
      const saveBody = JSON.parse(saveRes.body);
      assert.equal(saveBody.ibanAdded, true);
      assert.equal(saveBody.foreignNameUpdated, true);

      const mt940 = [
        ':20:100001',
        ':25:PT50003500000001234567820',
        ':28C:1/1',
        ':60F:C261204EUR1000,00',
        ':61:261204C250,00N004//TRF TECHLUSITANA SISTEMAS SA',
        ':86:FT 1001//TECHLUSITANA//PT50001800031928374650055//',
        ':62F:C261204EUR1250,00',
      ].join('\n');

      const boundary = '----B1ReconTestBoundary';
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="cgd.mt940"',
        'Content-Type: text/plain',
        '',
        mt940,
        `--${boundary}--`,
        '',
      ].join('\r\n');

      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/statements/export-draft',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: body,
      });

      assert.equal(res.statusCode, 200);
      const data = JSON.parse(res.body);
      assert.equal(data.status, 'bssDraft');
      assert.equal(data.accountNumber, '00012345678');
      assert.equal(data.totalRows, 1);
      assert.equal(data.matchedBpCount, 1);
      assert.equal(data.rows[0].bpCode, 'C10025');
      assert.equal(data.rows[0].reference.length <= 27, true);
    } finally {
      await ctx.app.close();
    }
  });
});
