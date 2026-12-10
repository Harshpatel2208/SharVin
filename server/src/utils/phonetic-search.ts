const kiranaGroups = [
  ['oil', 'tel', 'tail', 'singtel', 'kapasiya', 'sunflower', 'groundnut', 'mustard', 'sarso', 'soya', 'refind', 'refined'],
  ['sugar', 'khand', 'khnd', 'chini', 'cheeni', 'sakar', 'shakkar'],
  ['rice', 'chokha', 'chawal', 'chaval', 'basmati', 'kolam', 'sona masoori'],
  ['atta', 'aata', 'lot', 'flour', 'wheat', 'ghau', 'gehu', 'chakki', 'maida', 'mendo'],
  ['besan', 'chana lot', 'gram flour'],
  ['salt', 'mithu', 'meethu', 'namak', 'nimak', 'iodised'],
  ['tea', 'cha', 'chai', 'chay', 'patti', 'bhuki'],
  ['milk', 'dudh', 'doodh', 'chhas', 'buttermilk', 'dahi', 'curd', 'paneer'],
  ['ghee', 'ghi', 'butter', 'makhan', 'maska'],
  ['dal', 'daal', 'tuver', 'toor', 'arhar', 'mag', 'moong', 'mung', 'chana', 'urad', 'adadh', 'masoor', 'kathol'],
  ['haldi', 'haldar', 'turmeric'], ['mirchi', 'marchu', 'chilli', 'lal mirch'], ['jeera', 'jeeru', 'cumin'],
  ['dhana', 'dhaniya', 'coriander'], ['rai', 'mustard seeds'], ['hing', 'asafoetida'], ['masala', 'spices'],
  ['soap', 'sabu', 'sabun', 'detergent', 'washing powder', 'surf', 'kapda', 'nahvana'],
  ['biscuit', 'biskut', 'biscut', 'biskit', 'khari', 'toast', 'namkeen', 'farsan', 'wafers', 'chips'],
  ['poha', 'pauva', 'pauwa'], ['rava', 'sooji', 'suji', 'semolina'], ['noodles', 'maggi', 'megi', 'pasta'],
  ['coffee', 'kofi'], ['shampoo', 'shempu'], ['toothpaste', 'paste', 'manjan', 'colgate'],
  ['agarbatti', 'dhoop', 'incense'], ['matchbox', 'bakas', 'machis'], ['jaggery', 'gol', 'gud', 'gur'],
] as const;

const normalize = (value: string) => value.toLowerCase().trim().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
const words = (value: string) => normalize(value).split(' ').filter(Boolean);
const distinct = (values: readonly string[]) => [...new Set(values)];
const swaps: Record<string, string> = { ph: 'f', bh: 'b', gh: 'g', kh: 'k', dh: 'd', th: 't', sh: 's', ch: 'c', w: 'v', ee: 'i', oo: 'u', aa: 'a' };

export function phoneticFold(text: string): string {
  const word = normalize(text);
  if (!/^[a-z]+$/.test(word)) return '';
  return word.replace(/(.)\1+/g, '$1').replace(/ph|bh|gh|kh|dh|th|sh|ch|w|ee|oo|aa/g, (part) => swaps[part])
    .replace(/[aeiou]/g, '').replace(/(.)\1+/g, '$1');
}

// A short skeleton such as "s" is too broad for catalog search.
const usableFold = (text: string) => {
  const folded = phoneticFold(text);
  return folded.length >= 3 ? folded : '';
};

const termsByWord = new Map<string, string[]>();
const termsByFold = new Map<string, string[]>();
for (const group of kiranaGroups) {
  for (const term of group) {
    termsByWord.set(term, distinct([...(termsByWord.get(term) ?? []), ...group]));
    const folded = phoneticFold(term);
    if (folded.length >= 2) termsByFold.set(folded, distinct([...(termsByFold.get(folded) ?? []), ...group]));
  }
}

const synonyms = (word: string) => termsByWord.get(word) ?? termsByFold.get(phoneticFold(word)) ?? [];

export function searchTokens(rawQuery: string) {
  const tokens = words(rawQuery);
  const queryTokens: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const phrase = `${tokens[i]} ${tokens[i + 1] ?? ''}`;
    if (termsByWord.has(phrase)) {
      queryTokens.push(phrase);
      i++;
    } else {
      queryTokens.push(tokens[i]);
    }
  }
  return distinct(queryTokens);
}

export function expandSearchTerms(rawQuery: string): string[] {
  const tokens = searchTokens(rawQuery);
  return distinct([...tokens, ...tokens.flatMap(synonyms)]).slice(0, 48);
}

interface SearchableProduct {
  productName: string;
  brandName?: string | null;
  searchAliases?: string | null;
  barcode?: string | null;
  manufacturerBarcode?: string | null;
  systemGeneratedBarcode?: string | null;
  unitTiers?: { barcode?: string | null; tierName?: string }[];
  extraSearchText?: string[];
}

/** -1 means no match. Higher scores favor the entered name, brand or barcode over synonyms. */
export function scoreProductQuery(product: SearchableProduct, rawQuery: string) {
  const tokens = searchTokens(rawQuery);
  if (!tokens.length) return 0;
  const barcodes = [product.barcode, product.manufacturerBarcode, product.systemGeneratedBarcode, ...product.unitTiers?.map((tier) => tier.barcode) ?? []]
    .filter((value): value is string => Boolean(value)).map(normalize);
  if (barcodes.includes(normalize(rawQuery))) return 1000;
  const direct = [product.productName, product.brandName ?? '', ...barcodes, ...product.extraSearchText ?? [],
    ...product.unitTiers?.map((tier) => tier.tierName ?? '') ?? []].map(normalize);
  const aliases = normalize(product.searchAliases ?? '');
  const names = [normalize(product.productName), normalize(product.brandName ?? '')];
  const skeletons = new Set([...names, aliases].flatMap(words).map(usableFold).filter(Boolean));
  const wholeWord = (field: string, term: string) => ` ${field} `.includes(` ${term} `);
  let score = 0;
  for (const token of tokens) {
    if (direct.some((field) => wholeWord(field, token))) score += 8;
    else if (direct.some((field) => field.includes(token))) score += 6;
    // Automatically added synonyms should not outrank a shop's explicit nickname.
    else if (synonyms(token).some((term) => names.some((field) => wholeWord(field, term)))) score += 3;
    else if (wholeWord(aliases, token)) score += 5;
    else if (aliases.includes(token)) score += 4;
    else if (synonyms(token).some((term) => wholeWord(aliases, term))) score += 3;
    else if (skeletons.has(usableFold(token))) score += 2;
    else return -1;
  }
  return score;
}

export function matchesProductQuery(product: SearchableProduct, rawQuery: string): boolean {
  return scoreProductQuery(product, rawQuery) >= 0;
}

export function buildAutoSearchAliases(productName: string, brandName?: string | null, customAliases?: string | null): string {
  const autoAliases = searchTokens(`${productName} ${brandName ?? ''}`).flatMap((term) => termsByWord.get(term) ?? []);
  return [customAliases?.trim(), ...distinct(autoAliases)].filter(Boolean).join(' ');
}
