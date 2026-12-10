import type { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { expandSearchTerms, phoneticFold, scoreProductQuery, searchTokens } from './phonetic-search';

const possibleLetters: Partial<Record<string, string[]>> = { f: ['f', 'p'], v: ['v', 'w'] };

export function productSearchFilter(
  query: string,
  tierAccess: Prisma.ProductUnitTierWhereInput,
): Prisma.ProductWhereInput | undefined {
  const tokens = searchTokens(query);
  if (!tokens.length) return undefined;
  return { AND: tokens.map((token) => {
    const contains = (value: string) => ({ contains: value, mode: 'insensitive' as const });
    // Per token, cap SQL expansion and use the leading letter of a phrase as a candidate
    // check. The final matcher checks the complete phrase and every token.
    const terms = [...new Set(expandSearchTerms(token).map((term) => term.split(' ')[0]))];
    const folded = phoneticFold(token);
    const initial = folded.length >= 3 ? folded[0] : '';
    const nameCandidates = [...new Set([...terms, ...(initial ? possibleLetters[initial] ?? [initial] : [])])];
    return { OR: [
      ...nameCandidates.flatMap((term) => [
        { productName: contains(term) }, { brandName: contains(term) }, { searchAliases: contains(term) },
      ]),
      { manufacturerBarcode: contains(terms[0]) }, { systemGeneratedBarcode: contains(terms[0]) },
      { unitTiers: { some: { AND: [tierAccess, { OR: [
        { barcode: contains(terms[0]) }, { tierName: contains(terms[0]) },
      ] }] } } },
    ] };
  }) };
}

export function rankProductRows<T>(rows: T[], search: string, product: (row: T) => Parameters<typeof scoreProductQuery>[0]) {
  if (!search.trim()) return rows;
  return rows.map((row) => ({ row, score: scoreProductQuery(product(row), search) }))
    .filter(({ score }) => score >= 0).sort((a, b) => b.score - a.score).map(({ row }) => row);
}

export async function rankedOfferPage(
  where: Prisma.WholesalerProductWhereInput,
  tierAccess: Prisma.ProductUnitTierWhereInput,
  orderBy: Prisma.WholesalerProductOrderByWithRelationInput[],
  search: string,
  skip: number,
  limit: number,
) {
  // Score before pagination so an exact match cannot be hidden on a later page.
  const rows = await prisma.wholesalerProduct.findMany({ where, orderBy, select: {
    id: true, product: { select: {
      productName: true, brandName: true, searchAliases: true, manufacturerBarcode: true, systemGeneratedBarcode: true,
      unitTiers: { where: tierAccess, select: { barcode: true, tierName: true } },
    } },
  } });
  const ranked = rankProductRows(rows, search, (row) => row.product);
  return { total: ranked.length, ids: ranked.slice(skip, skip + limit).map(({ id }) => id) };
}
