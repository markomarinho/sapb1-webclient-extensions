import type { B1BusinessPartnerRecord } from '../b1/hanaReadRepository.js';

export interface BpMatchResult {
  cardCode: string;
  cardName: string;
  confidence: number;
  method:
    | 'EXACT_IBAN'
    | 'EXACT_NIF'
    | 'FOREIGN_NAME_EXACT'
    | 'FOREIGN_NAME_FUZZY'
    | 'BP_NAME_EXACT'
    | 'BP_NAME_FUZZY';
  matchedOn: string;
}

const STOP_WORDS = new Set([
  'LDA',
  'SA',
  'S',
  'A',
  'UNIP',
  'UNIPESSOAL',
  'SOCIEDADE',
  'DE',
  'DA',
  'DO',
  'DOS',
  'DAS',
  'E',
  'EM',
  'TRF',
  'TRANSFERENCIA',
  'PORTUGAL',
  'LIMITADA',
]);

/**
 * Strips Portuguese accents, punctuation, and legal suffixes so truncated bank names
 * (e.g. "EMPRESA EXEMPLO SERVICOS FICTICIO") match SAP OCRD.CardFName / CardName reliably.
 */
export function normalizeBpName(raw: string): string {
  const ascii = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ');

  const tokens = ascii
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));

  return tokens.join(' ');
}

function tokenize(normalized: string): string[] {
  return normalized.split(/\s+/).filter((t) => t.length >= 3);
}

function tokenOverlapScore(queryTokens: string[], candidateTokens: string[]): number {
  if (queryTokens.length === 0 || candidateTokens.length === 0) return 0;
  let hits = 0;
  for (const qt of queryTokens) {
    if (
      candidateTokens.some(
        (ct) =>
          ct === qt ||
          (qt.length >= 4 && ct.startsWith(qt)) ||
          (ct.length >= 4 && qt.startsWith(ct))
      )
    ) {
      hits++;
    }
  }
  const precision = hits / queryTokens.length;
  const recall = hits / candidateTokens.length;
  return (2 * precision * recall) / (precision + recall || 1);
}

function bigramDice(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const mapA = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    mapA.set(bg, (mapA.get(bg) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const cnt = mapA.get(bg) ?? 0;
    if (cnt > 0) {
      overlap++;
      mapA.set(bg, cnt - 1);
    }
  }
  return (2 * overlap) / (a.length - 1 + b.length - 1);
}

interface IndexedName {
  bp: B1BusinessPartnerRecord;
  normName: string;
  tokens: string[];
}

/**
 * Pure SAP B1 Master Data matching index (OCRD + OCRB).
 * Name priority: ALWAYS searches Foreign Name (CardFName) FIRST, then BP Name (CardName) as fallback.
 */
export class BpMatchingIndex {
  private readonly ibanMap = new Map<string, B1BusinessPartnerRecord>();
  private readonly nifMap = new Map<string, B1BusinessPartnerRecord>();
  private readonly foreignNameMap = new Map<string, B1BusinessPartnerRecord[]>();
  private readonly bpNameMap = new Map<string, B1BusinessPartnerRecord[]>();
  private readonly foreignEntries: IndexedName[] = [];
  private readonly bpEntries: IndexedName[] = [];

  constructor(bps: B1BusinessPartnerRecord[]) {
    for (const bp of bps) {
      for (const ib of bp.ibans) {
        const clean = ib.replace(/\s+/g, '').toUpperCase();
        if (clean && !this.ibanMap.has(clean)) {
          this.ibanMap.set(clean, bp);
        }
      }
      if (bp.nif) {
        const cleanNif = bp.nif.replace(/^PT/i, '').replace(/\D/g, '');
        if (cleanNif && !this.nifMap.has(cleanNif)) {
          this.nifMap.set(cleanNif, bp);
        }
      }

      if (bp.foreignName?.trim()) {
        const norm = normalizeBpName(bp.foreignName);
        if (norm) {
          const arr = this.foreignNameMap.get(norm) ?? [];
          arr.push(bp);
          this.foreignNameMap.set(norm, arr);
          this.foreignEntries.push({ bp, normName: norm, tokens: tokenize(norm) });
        }
      }

      if (bp.cardName?.trim()) {
        const norm = normalizeBpName(bp.cardName);
        if (norm) {
          const arr = this.bpNameMap.get(norm) ?? [];
          arr.push(bp);
          this.bpNameMap.set(norm, arr);
          this.bpEntries.push({ bp, normName: norm, tokens: tokenize(norm) });
        }
      }
    }
  }

  private pickPreferred(
    list: B1BusinessPartnerRecord[],
    direction?: 'CREDIT' | 'DEBIT'
  ): B1BusinessPartnerRecord {
    if (!direction) return list[0];
    const wantType = direction === 'CREDIT' ? 'C' : 'S';
    return list.find((b) => b.cardType === wantType) ?? list[0];
  }

  private findBestFuzzy(
    entries: IndexedName[],
    normQuery: string,
    direction?: 'CREDIT' | 'DEBIT'
  ): { bp: B1BusinessPartnerRecord; confidence: number } | null {
    const qTokens = tokenize(normQuery);
    const qCompact = normQuery.replace(/\s+/g, '');
    let best: { bp: B1BusinessPartnerRecord; score: number } | null = null;

    for (const entry of entries) {
      const cCompact = entry.normName.replace(/\s+/g, '');
      let score = Math.max(
        tokenOverlapScore(qTokens, entry.tokens),
        bigramDice(qCompact, cCompact)
      );

      if (
        normQuery.length >= 6 &&
        (entry.normName.startsWith(normQuery) ||
          normQuery.startsWith(entry.normName) ||
          entry.normName.includes(normQuery) ||
          normQuery.includes(entry.normName))
      ) {
        score = Math.max(score, 0.82);
      }

      if (direction) {
        const wantType = direction === 'CREDIT' ? 'C' : 'S';
        if (entry.bp.cardType === wantType) score += 0.04;
      }

      if (score >= 0.55 && (!best || score > best.score)) {
        best = { bp: entry.bp, score };
      }
    }

    if (!best) return null;
    return { bp: best.bp, confidence: Math.min(89, Math.round(best.score * 90)) };
  }

  match(input: {
    counterpartyIban?: string;
    counterpartyNif?: string;
    counterpartyName?: string;
    direction?: 'CREDIT' | 'DEBIT';
  }): BpMatchResult | null {
    const cleanIban = input.counterpartyIban?.replace(/\s+/g, '').toUpperCase();
    const cleanNif = input.counterpartyNif?.replace(/^PT/i, '').replace(/\D/g, '');
    const normName = input.counterpartyName ? normalizeBpName(input.counterpartyName) : '';

    // 1. Exact IBAN (OCRB)
    if (cleanIban) {
      const bp = this.ibanMap.get(cleanIban);
      if (bp) {
        return {
          cardCode: bp.cardCode,
          cardName: bp.cardName,
          confidence: 98,
          method: 'EXACT_IBAN',
          matchedOn: cleanIban,
        };
      }
    }

    // 2. Exact NIF (OCRD.LicTradNum)
    if (cleanNif) {
      const bp = this.nifMap.get(cleanNif);
      if (bp) {
        return {
          cardCode: bp.cardCode,
          cardName: bp.cardName,
          confidence: 95,
          method: 'EXACT_NIF',
          matchedOn: cleanNif,
        };
      }
    }

    if (normName) {
      // 3a. Foreign Name (CardFName) — EXACT normalized match FIRST
      const fnExact = this.foreignNameMap.get(normName);
      if (fnExact && fnExact.length > 0) {
        const bp = this.pickPreferred(fnExact, input.direction);
        return {
          cardCode: bp.cardCode,
          cardName: bp.cardName,
          confidence: 94,
          method: 'FOREIGN_NAME_EXACT',
          matchedOn: input.counterpartyName ?? normName,
        };
      }

      // 3b. Foreign Name (CardFName) — FUZZY/PREFIX match SECOND
      const fnFuzzy = this.findBestFuzzy(this.foreignEntries, normName, input.direction);
      if (fnFuzzy) {
        return {
          cardCode: fnFuzzy.bp.cardCode,
          cardName: fnFuzzy.bp.cardName,
          confidence: fnFuzzy.confidence,
          method: 'FOREIGN_NAME_FUZZY',
          matchedOn: input.counterpartyName ?? normName,
        };
      }

      // 4a. BP Name (CardName) — EXACT normalized fallback
      const bpExact = this.bpNameMap.get(normName);
      if (bpExact && bpExact.length > 0) {
        const bp = this.pickPreferred(bpExact, input.direction);
        return {
          cardCode: bp.cardCode,
          cardName: bp.cardName,
          confidence: 92,
          method: 'BP_NAME_EXACT',
          matchedOn: input.counterpartyName ?? normName,
        };
      }

      // 4b. BP Name (CardName) — FUZZY/PREFIX fallback
      const bpFuzzy = this.findBestFuzzy(this.bpEntries, normName, input.direction);
      if (bpFuzzy) {
        return {
          cardCode: bpFuzzy.bp.cardCode,
          cardName: bpFuzzy.bp.cardName,
          confidence: bpFuzzy.confidence,
          method: 'BP_NAME_FUZZY',
          matchedOn: input.counterpartyName ?? normName,
        };
      }
    }

    return null;
  }
}
