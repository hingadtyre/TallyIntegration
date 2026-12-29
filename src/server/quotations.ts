import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  blankQuotation,
  emptyProfile,
  quotationProblem,
  type Quotation,
  type QuotationDetails,
  type QuotationProfile,
} from '../shared/quotation.js';
import { localWorkspaceUser, type WorkspaceUser } from './workspace-user.js';
import { InputError, requireText } from './validation.js';

function fields(input: unknown, keys: string[]): Record<string, string> {
  if (!input || typeof input !== 'object') throw new InputError('Check the quotation fields.');
  const obj = input as Record<string, unknown>;
  return Object.fromEntries(
    keys.map((key) => {
      const value = obj[key];
      if (typeof value !== 'string' || value.length > 2000)
        throw new InputError('Check the length of the quotation fields.');
      return [key, value];
    }),
  );
}

function checkedDetails(input: unknown): QuotationDetails {
  const base = blankQuotation('');
  const checked = fields(input, [
    'party',
    'address',
    'phone',
    'gstin',
    'reference',
    'validUntil',
    'terms',
  ]);
  const obj = input as typeof base | undefined;
  if (
    !obj ||
    typeof obj.alternatives !== 'boolean' ||
    !Array.isArray(obj.lines) ||
    obj.lines.length > 200
  )
    throw new InputError('Use up to 200 quotation lines.');
  if (
    checked.validUntil &&
    (!/^\d{4}-\d\d-\d\d$/.test(checked.validUntil) ||
      !Number.isFinite(Date.parse(checked.validUntil)) ||
      new Date(checked.validUntil).toISOString().slice(0, 10) !== checked.validUntil)
  )
    throw new InputError('Enter a valid date.');
  return {
    ...base,
    ...checked,
    alternatives: obj.alternatives,
    lines: obj.lines.map((line) => {
      const data = fields(line, ['description', 'unit', 'quantity', 'price']);
      if (
        (line.pricePending !== undefined && typeof line.pricePending !== 'boolean') ||
        (line.pricePending && data.price !== '')
      )
        throw new InputError('A pending price must be blank. Check the quotation line.');
      return {
        description: data.description,
        unit: data.unit,
        quantity: data.quantity,
        price: data.price,
        ...(line.pricePending && { pricePending: true }),
      };
    }),
  };
}

function checkedProfile(input: unknown): QuotationProfile {
  const obj = input as QuotationProfile | undefined;
  const checked = fields(obj, ['name', 'address', 'email', 'phone', 'gstin', 'terms']);
  if (!checked.name.trim()) throw new InputError('Enter the printed business name.');
  const image = obj?.logo;
  if (typeof image !== 'string' || image.length > 700000)
    throw new InputError('Choose a smaller logo.');
  if (image) {
    if (!/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(image))
      throw new InputError('Choose a PNG or JPEG logo.');
    const bytes = Buffer.from(image.slice(22), 'base64');
    if (
      bytes.length < 33 ||
      bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
      bytes.toString('ascii', 12, 16) !== 'IHDR' ||
      bytes.readUInt32BE(16) > 640 ||
      bytes.readUInt32BE(20) > 400
    )
      throw new InputError('Choose a valid, smaller logo.');
  }
  return { ...emptyProfile, ...checked, logo: image };
}
function conflict(): never {
  throw new InputError(
    'This quotation changed. Reopen the saved quotation before continuing.',
    409,
  );
}
const quoteDate = () =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

export class Quotations {
  constructor(private readonly db: DatabaseSync) {}

  private get(company: string, id: string, user: WorkspaceUser): Quotation {
    const row = this.db
      .prepare(
        'SELECT id, number, date, version, issued, details, created_by, creator_role FROM quotations WHERE company_id=? AND id=?',
      )
      .get(company, id);
    if (!row) throw new InputError('Quotation not found for this company.', 404);
    const details: QuotationDetails = JSON.parse(String(row.details));
    return {
      id,
      createdBy: row.created_by as string | null,
      isCreator: row.creator_role === user.role && row.created_by === user.username,
      number: Number(row.number),
      date: String(row.date),
      issued: !!row.issued,
      version: Number(row.version),
      party: details.party,
      details,
    };
  }

  private businessDetails(company: string, name: string) {
    const profileRow = this.db
      .prepare('SELECT profile, version FROM quotation_profiles WHERE company_id=?')
      .get(company);
    const profile: QuotationProfile = profileRow
      ? JSON.parse(String(profileRow.profile))
      : { ...emptyProfile, name };
    return { profile, profileVersion: Number(profileRow?.version ?? 0) };
  }

  async command(
    action: string,
    input: Record<string, unknown>,
    user: WorkspaceUser = localWorkspaceUser,
  ) {
    const viewer = user.role === 'viewer';
    if (viewer && (action === 'profile' || action === 'delete-draft'))
      throw new InputError('Only the workspace owner can do this.', 403);
    const company = requireText(input.companyId, 'Company');
    const companyRow = this.db.prepare('SELECT name FROM companies WHERE id=?').get(company);
    if (!companyRow) throw new InputError('Select a saved Tally company.');
    const companyName = String(companyRow.name);
    if (action === 'home') {
      const history = this.db
        .prepare(
          "SELECT id,number,date,issued,version,created_by AS createdBy,json_extract(details,'$.party') AS party FROM quotations WHERE company_id=? ORDER BY number DESC",
        )
        .all(company)
        .map((row) => ({ ...row, issued: !!row.issued }));
      return { ...this.businessDetails(company, companyName), history };
    }
    if (action === 'profile') {
      const { profileVersion } = this.businessDetails(company, companyName);
      if (input.version !== profileVersion)
        throw new InputError(
          'The business details changed. Reopen Quotations before editing them.',
          409,
        );
      const next = checkedProfile(input.profile);
      this.db
        .prepare(
          'INSERT INTO quotation_profiles(company_id,version,profile) VALUES (?,?,?) ON CONFLICT(company_id) DO UPDATE SET version=excluded.version,profile=excluded.profile',
        )
        .run(company, profileVersion + 1, JSON.stringify(next));
      return { profile: next, profileVersion: profileVersion + 1 };
    }
    const id = requireText(input.id, 'Quotation');
    if (action === 'new') {
      const { profile, profileVersion } = this.businessDetails(company, companyName);
      if (!profileVersion) throw new InputError('Save the business details first.');
      const original = input.copyFrom
        ? this.get(company, requireText(input.copyFrom, 'Original quotation'), user)
        : undefined;
      if (viewer && original && !original.issued)
        throw new InputError('Only issued quotations can be duplicated.', 403);
      const details = original
        ? { ...original.details, validUntil: '' }
        : input.details === undefined
          ? blankQuotation(profile.terms)
          : checkedDetails(input.details);
      if (
        !original &&
        input.details !== undefined &&
        !details.lines.some((line) => line.description.trim())
      )
        throw new InputError('Enter an item description to start the quotation.');
      this.db
        .prepare(
          `INSERT INTO quotations(company_id,id,number,date,version,details,created_by,creator_role)
          SELECT $company,$id,1+MAX(
            COALESCE((SELECT MAX(number) FROM quotations WHERE company_id=$company),0),
            COALESCE((SELECT MAX(number) FROM deleted_quotation_numbers WHERE company_id=$company),0)
          ),$date,0,$details,$creator,$role
          WHERE NOT EXISTS (SELECT 1 FROM deleted_quotation_numbers WHERE company_id=$company AND id=$id)
          ON CONFLICT(company_id,id) DO NOTHING`,
        )
        .run({
          $company: company,
          $id: id,
          $date: quoteDate(),
          $details: JSON.stringify(details),
          $creator: user.username,
          $role: user.role,
        });
      const draft = this.get(company, id, user);
      if (
        input.details !== undefined &&
        (!draft.isCreator ||
          draft.issued ||
          draft.version !== 0 ||
          JSON.stringify(draft.details) !== JSON.stringify(details))
      )
        conflict();
      if (viewer && (!draft.isCreator || draft.issued)) conflict();
      return draft;
    }
    const quote = this.get(company, id, user);
    if (action === 'open') return quote;
    if (action === 'issued-pdf' && quote.issued) {
      const row = this.db
        .prepare('SELECT pdf FROM quotations WHERE company_id=? AND id=?')
        .get(company, id)!;
      return { pdf: Buffer.from(row.pdf as Uint8Array).toString('base64') };
    }
    if (viewer && !quote.isCreator)
      throw new InputError('You can only change your own drafts.', 403);
    if (input.version !== quote.version) {
      // A lost response can leave the client retrying an already committed autosave.
      if (
        action === 'save' &&
        !quote.issued &&
        input.version === quote.version - 1 &&
        JSON.stringify(checkedDetails(input.details)) === JSON.stringify(quote.details)
      )
        return { version: quote.version };
      conflict();
    }
    if (action === 'issue') {
      if (!quote.issued && quote.date !== quoteDate())
        throw new InputError(
          'The quotation date has changed. Go back to edit and preview the PDF again before issuing.',
          409,
        );
      if (
        typeof input.key !== 'string' ||
        !this.db
          .prepare(
            'UPDATE quotations SET issued=1 WHERE company_id=? AND id=? AND version=? AND preview_key=? AND pdf IS NOT NULL',
          )
          .run(company, id, quote.version, input.key).changes
      )
        conflict();
      return this.get(company, id, user);
    }
    if (quote.issued) conflict();
    if (action === 'delete-draft') {
      const deleted = this.db
        .prepare('DELETE FROM quotations WHERE company_id=? AND id=? AND issued=0 AND version=?')
        .run(company, id, quote.version);
      if (!deleted.changes) conflict();
      return { deleted: true };
    }
    if (action === 'save') {
      const details = checkedDetails(input.details);
      const saved = this.db
        .prepare(
          'UPDATE quotations SET details=?,version=version+1,pdf=NULL,preview_key=NULL WHERE company_id=? AND id=? AND issued=0 AND version=?',
        )
        .run(JSON.stringify(details), company, id, quote.version);
      if (!saved.changes) conflict();
      return { version: quote.version + 1 };
    }
    if (action === 'preview') {
      quote.date = quoteDate();
      const problem = quotationProblem(quote.details, quote.date);
      if (problem) throw new InputError(problem);
      const { renderQuotation } = await import('./quotation-pdf.js');
      const pdf = await renderQuotation(this.businessDetails(company, companyName).profile, quote);
      const key = randomUUID();
      if (
        !this.db
          .prepare(
            'UPDATE quotations SET date=?,pdf=?,preview_key=? WHERE company_id=? AND id=? AND issued=0 AND version=?',
          )
          .run(quote.date, pdf, key, company, id, quote.version).changes
      )
        conflict();
      return { pdf: pdf.toString('base64'), key };
    }
    throw new InputError('Quotation action not found.', 404);
  }
}
