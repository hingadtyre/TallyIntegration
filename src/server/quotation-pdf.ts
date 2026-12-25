import { createRequire } from 'node:module';
import pdfMake from 'pdfmake';
import type {
  Content,
  CustomTableLayout,
  TableCell,
  TDocumentDefinitions,
  TFontDictionary,
} from 'pdfmake/interfaces.js';
import {
  quotationNumber,
  quotationTotal,
  linePaise,
  quoteMoney,
  type Quotation,
  type QuotationLine,
  type QuotationProfile,
} from '../shared/quotation.js';

const require = createRequire(import.meta.url);
const fonts: TFontDictionary = require('pdfmake/fonts/Roboto.js');
pdfMake.addFonts(fonts);
const fontPaths = new Set(Object.values(fonts.Roboto));
pdfMake.setLocalAccessPolicy((path) => fontPaths.has(path));
pdfMake.setUrlAccessPolicy(() => false);

const ink = '#24262A';
const charcoal = '#292B30';
const orange = '#F28336';
const copper = '#A54713';
const muted = '#575B62';
const rule = '#DADCE0';
const wash = '#FFF1E5';
const inset = 38;
// A4 width in points. Fixed columns let pdfmake wrap long, unbroken SKUs and contact details
// instead of expanding the whole table past the right margin.
const printableWidth = 595.28 - 2 * inset;
const sideColumn = 170;
const columnGap = 20;
const pairedWidth = printableWidth - sideColumn - columnGap;
const itemPadding = 10;
const flush: CustomTableLayout = {
  hLineWidth: () => 0,
  vLineWidth: () => 0,
  paddingLeft: () => 0,
  paddingRight: () => 0,
  paddingTop: () => 0,
  paddingBottom: () => 0,
};

function displayDate(date: string): string {
  return new Intl.DateTimeFormat('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(date));
}

function caption(text: string): Content {
  return {
    text,
    bold: true,
    color: copper,
    fontSize: 9,
    characterSpacing: 0.7,
    margin: [0, 0, 0, 5],
  };
}

function itemRow(cells: TableCell[], header = false): Content {
  const numbers = [66, 84, 100];
  const description =
    printableWidth - numbers.reduce((sum, width) => sum + width, 0) - 8 * itemPadding;
  return {
    table: { widths: [description, ...numbers], body: [cells] },
    layout: {
      ...flush,
      hLineWidth: (i) => (i === 1 ? (header ? 1.5 : 0.5) : 0),
      hLineColor: () => (header ? orange : rule),
      fillColor: () => (header ? '#F0F0F1' : null),
      paddingLeft: () => itemPadding,
      paddingRight: () => itemPadding,
      paddingTop: () => (header ? 9 : 11),
      paddingBottom: () => (header ? 9 : 11),
    },
  };
}

function priceCells(line: QuotationLine): TableCell[] {
  if (line.pricePending)
    return [
      { text: 'To be confirmed', colSpan: 2, alignment: 'right', bold: true, color: copper },
      '',
    ];
  const amount = linePaise(line);
  if (amount === null) throw new Error('Complete the quotation line before creating a PDF.');
  return [
    { text: quoteMoney(Math.round(Number(line.price) * 100)), alignment: 'right' },
    { text: quoteMoney(amount), alignment: 'right', bold: true },
  ];
}

export function quotationDocument(
  profile: QuotationProfile,
  quote: Quotation,
): TDocumentDefinitions {
  const { details } = quote;
  const id = quotationNumber(quote.number);
  const sellerContact = [
    profile.address,
    [profile.phone, profile.email].filter(Boolean).join('   ·   '),
    profile.gstin && 'GSTIN ' + profile.gstin,
  ].filter(Boolean);
  const recipient = [
    details.party,
    details.address,
    details.phone,
    details.gstin && 'GSTIN ' + details.gstin,
  ].filter(Boolean);
  const meta: Content[] = [];
  if (details.validUntil)
    meta.push(caption('Valid until'), { text: displayDate(details.validUntil), bold: true });
  if (details.reference)
    meta.push(
      { text: 'Reference', style: 'referenceLabel', margin: [0, meta.length ? 9 : 0, 0, 3] },
      details.reference,
    );

  const seller: Content[] = [
    { text: profile.name, fontSize: profile.logo ? 15 : 23, bold: true, margin: [0, 0, 0, 4] },
    ...sellerContact.map((text) => ({ text, fontSize: 9.5, color: muted })),
  ];
  const content: Content[] = [
    {
      columns: [
        ...(profile.logo
          ? [{ width: sideColumn, image: profile.logo, fit: [166, 65] as [number, number] }]
          : []),
        {
          width: profile.logo ? pairedWidth : printableWidth,
          stack: seller,
          alignment: profile.logo ? 'right' : 'left',
        },
      ],
      columnGap,
      margin: [0, 0, 0, 20],
    },
    // The title band runs to the paper edges; its text follows the same grid as the items.
    {
      margin: [-inset, 0, -inset, 0],
      table: {
        widths: ['*', 'auto'],
        body: [
          [
            {
              text: 'Quotation',
              bold: true,
              fontSize: 35,
              lineHeight: 1,
              color: '#FFFFFF',
              margin: [inset, 0, 0, 0],
            },
            {
              stack: [
                { text: id, fontSize: 15, bold: true, color: '#FFB784' },
                {
                  text: displayDate(quote.date),
                  color: '#FFFFFF',
                  fontSize: 10,
                  margin: [0, 3, 0, 0],
                },
              ],
              alignment: 'right',
              margin: [16, 3, inset, 0],
            },
          ],
        ],
      },
      layout: {
        ...flush,
        fillColor: () => charcoal,
        paddingTop: () => 16,
        paddingBottom: () => 16,
      },
    },
  ];

  if (recipient.length || meta.length)
    content.push({
      columns: [
        ...(recipient.length
          ? [
              {
                width: meta.length ? pairedWidth : printableWidth,
                stack: [
                  caption('Prepared for'),
                  ...recipient.map((text, i) => ({
                    text,
                    fontSize: i === 0 && details.party ? 15 : 10,
                    bold: i === 0 && !!details.party,
                    margin: [0, 0, 0, 2] as [number, number, number, number],
                  })),
                ],
              },
            ]
          : []),
        ...(meta.length
          ? [{ width: recipient.length ? sideColumn : printableWidth, stack: meta }]
          : []),
      ],
      columnGap,
      margin: [0, 18, 0, 0],
    });

  const headers = ['Description', 'Quantity', 'Unit price', 'Amount'];
  if (details.alternatives) {
    headers[0] = 'Alternative option';
    headers[3] = 'Option price';
  }
  const headings = itemRow(
    headers.map((text, i) => ({
      text,
      bold: true,
      fontSize: 9.5,
      alignment: i === 0 ? 'left' : 'right',
    })),
    true,
  );
  const closing: Content[] = [];
  const total = quotationTotal(details);
  if (total) {
    if (total.paise === null) throw new Error('Check the quotation total before creating a PDF.');
    closing.push(
      itemRow([
        { text: total.label, bold: true, colSpan: 2, fillColor: wash },
        '',
        {
          text: quoteMoney(total.paise),
          bold: true,
          alignment: 'right',
          color: copper,
          colSpan: 2,
          fillColor: wash,
        },
        '',
      ]),
    );
  }
  if (details.lines.some((line) => !line.pricePending))
    closing.push({
      text: 'Prices include tax.',
      alignment: 'right',
      color: muted,
      fontSize: 9.5,
      margin: [10, 9, 10, 0],
    });
  if (details.terms.trim())
    closing.push({
      margin: [0, 21, 0, 0],
      table: {
        widths: [printableWidth - 2.5],
        body: [
          [
            {
              stack: [caption('Terms'), { text: details.terms, fontSize: 10 }],
              margin: [10, 0, 0, 0],
            },
          ],
        ],
      },
      layout: { ...flush, vLineWidth: (i) => (i === 0 ? 2.5 : 0), vLineColor: () => orange },
    });
  content.push({
    margin: [0, 18, 0, 0],
    layout: flush,
    table: {
      widths: ['*'],
      headerRows: 1,
      keepWithHeaderRows: 1,
      dontBreakRows: true,
      body: [
        [headings],
        ...details.lines.map((line, index) => {
          const row = itemRow([
            { text: line.description },
            { text: [line.quantity, line.unit].filter(Boolean).join(' '), alignment: 'right' },
            ...priceCells(line),
          ]);
          // Keep the closing details with the final item across a page boundary.
          return [index === details.lines.length - 1 ? { stack: [row, ...closing] } : row];
        }),
      ],
    },
  });
  return {
    info: { title: id, author: profile.name },
    pageSize: 'A4',
    pageMargins: [inset, 32, inset, 52],
    defaultStyle: { font: 'Roboto', fontSize: 10.5, color: ink, lineHeight: 1.18 },
    styles: { referenceLabel: { bold: true, color: copper, characterSpacing: 0.7, fontSize: 9 } },
    content,
    footer: (page, count) => ({
      margin: [inset, 9, inset, 0],
      fontSize: 8.5,
      color: muted,
      table: {
        widths: ['*', 'auto'],
        body: [
          [
            { text: id, bold: true },
            { text: `Page ${page} of ${count}`, alignment: 'right' },
          ],
        ],
      },
      layout: {
        ...flush,
        hLineWidth: (i) => (i === 0 ? 0.65 : 0),
        hLineColor: () => rule,
        paddingTop: () => 7,
      },
    }),
  };
}

export function renderQuotation(profile: QuotationProfile, quote: Quotation) {
  return pdfMake.createPdf(quotationDocument(profile, quote)).getBuffer();
}
