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
  pricePending?: boolean;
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
  createdBy?: string | null;
  id: string;
  number: number;
  party: string;
  issued: boolean;
  date: string;
  version: number;
}

export interface Quotation extends QuotationSummary {
  isCreator?: boolean;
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

function quantityThousandths(quantity: string): number {
  return /^\d{1,6}(?:\.\d{1,3})?$/.test(quantity) ? Math.round(Number(quantity) * 1000) : 0;
}

// Keep money in paise. Up to three decimals in a quantity supports fractional Tally units.
export function linePaise(line: QuotationLine): number | null {
  if (line.pricePending || !/^\d{1,7}(?:\.\d{1,2})?$/.test(line.price)) return null;
  const thousandths = quantityThousandths(line.quantity);
  if (!thousandths) return null;
  const paise = Math.round(Number(line.price) * 100);
  const product = BigInt(thousandths) * BigInt(paise);
  return Number((product + 500n) / 1000n);
}
const currency = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
export const quoteMoney = (paise: number) => currency.format(paise / 100);

function subtotalLabel(lines: QuotationLine[], pending: QuotationLine[]) {
  const description = pending[0].description.trim().replace(/\s+/g, ' ');
  const generic = 'Subtotal of priced items';
  if (pending.length > 1 || !description || description.length > 40) return generic;
  // A named exclusion would be misleading if another line with that name has a price.
  if (
    lines.some(
      (line) =>
        !line.pricePending &&
        line.description.trim().replace(/\s+/g, ' ').toLowerCase() === description.toLowerCase(),
    )
  )
    return generic;
  return (
    'Subtotal excluding ' + description.replace(/^[A-Z](?=[a-z])/, (letter) => letter.toLowerCase())
  );
}

// A missing total hides the row. A missing amount keeps unfinished input visible as a dash.
export function quotationTotal(details: QuotationDetails) {
  if (details.alternatives || !details.lines.length) return null;
  const pending = details.lines.filter((line) => line.pricePending);
  if (pending.length === details.lines.length) return null;

  const label = pending.length ? subtotalLabel(details.lines, pending) : 'Grand total';
  let paise = 0;
  for (const line of details.lines) {
    if (line.pricePending) continue;
    const amount = linePaise(line);
    if (amount === null || !Number.isSafeInteger(paise + amount)) return { label, paise: null };
    paise += amount;
  }
  return { label, paise };
}

export function quotationProblem(details: QuotationDetails, date: string): string {
  if (!details.lines.length) return 'Add at least one item.';
  for (const [index, line] of details.lines.entries()) {
    if (!line.description.trim()) return `Enter a description for row ${index + 1}.`;
    if (line.pricePending) {
      if (!quantityThousandths(line.quantity)) return `Check the quantity for row ${index + 1}.`;
      if (line.price !== '') return `Clear the pending price for row ${index + 1}.`;
    } else if (linePaise(line) === null)
      return `Check the quantity and tax-inclusive price for row ${index + 1}.`;
  }
  if (details.validUntil && details.validUntil < date)
    return 'Choose a validity date on or after the quotation date.';
  if (quotationTotal(details)?.paise === null) return 'The quotation total is too large.';
  return '';
}
