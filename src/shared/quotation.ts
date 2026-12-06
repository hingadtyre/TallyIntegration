export interface QuotationProfile {
  name: string;
  address: string;
  phone: string;
  email: string;
  gstin: string;
  terms: string;
  logo: string;
}

export interface QuotationLine {
  description: string;
  unit: string;
  quantity: string;
  price: string;
}

export interface QuotationDetails {
  party: string;
  address: string;
  phone: string;
  gstin: string;
  reference: string;
  validUntil: string;
  terms: string;
  alternatives: boolean;
  lines: QuotationLine[];
}

export interface QuotationSummary {
  id: string;
  number: number;
  party: string;
  issued: boolean;
  date: string;
}

export interface Quotation extends QuotationSummary {
  version: number;
  details: QuotationDetails;
}

export interface QuotationHome {
  profile: QuotationProfile;
  profileVersion: number;
  history: QuotationSummary[];
}

export const emptyProfile: QuotationProfile = {
  name: '',
  address: '',
  phone: '',
  email: '',
  gstin: '',
  terms: '',
  logo: '',
};
export function blankQuotation(terms: string): QuotationDetails {
  return {
    party: '',
    address: '',
    phone: '',
    gstin: '',
    reference: '',
    validUntil: '',
    terms,
    alternatives: false,
    lines: [],
  };
}
export function blankLine(description = '', unit = ''): QuotationLine {
  return { description, unit, quantity: '1', price: '' };
}
export function quotationNumber(number: number) {
  return 'Q-' + String(number).padStart(4, '0');
}

// Keep money in paise. Up to three decimals in a quantity supports fractional Tally units.
export function linePaise(line: QuotationLine): number | null {
  if (!/^\d{1,6}(?:\.\d{1,3})?$/.test(line.quantity) || !/^\d{1,7}(?:\.\d{1,2})?$/.test(line.price))
    return null;
  const thousandths = Math.round(Number(line.quantity) * 1000);
  if (!thousandths) return null;
  const paise = Math.round(Number(line.price) * 100);
  const product = BigInt(thousandths) * BigInt(paise);
  return Number((product + 500n) / 1000n);
}
const currency = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
export const quoteMoney = (paise: number) => currency.format(paise / 100);

export function quotationProblem(details: QuotationDetails, date: string): string {
  if (!details.lines.length) return 'Add at least one item.';
  for (const [index, line] of details.lines.entries()) {
    if (!line.description.trim()) return `Enter a description for row ${index + 1}.`;
    if (linePaise(line) === null)
      return `Check the quantity and tax-inclusive price for row ${index + 1}.`;
  }
  if (details.validUntil && details.validUntil < date)
    return 'Choose a validity date on or after the quotation date.';
  const total = details.lines.reduce((sum, line) => sum + linePaise(line)!, 0);
  if (!details.alternatives && !Number.isSafeInteger(total))
    return 'The quotation total is too large.';
  return '';
}
