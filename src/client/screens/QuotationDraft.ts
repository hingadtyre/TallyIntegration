import { requestJson, RequestError } from '../api.js';
import type { Quotation, QuotationDetails } from '../../shared/quotation.js';

// Serialize autosaves so an older response cannot replace a later edit.
// A preview waits for every pending keystroke to reach the local workspace.
export class QuotationDraft {
  details: QuotationDetails;
  version: number;
  private saved: QuotationDetails;
  private writing?: Promise<void>;
  private unacknowledged?: QuotationDetails;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(
    private companyId: string,
    public quote: Quotation,
  ) {
    this.saved = this.details = quote.details;
    this.version = quote.version;
  }
  get canSave() {
    return (
      !!this.quote.number ||
      !!this.unacknowledged ||
      this.details.lines.some((line) => line.description.trim())
    );
  }
  get dirty() {
    if (this.canSave) return this.saved !== this.details;
    const { lines, ...fields } = this.details;
    return (
      lines.some((line) => line.price || line.pricePending || line.quantity !== '1' || line.unit) ||
      Object.entries(fields).some(
        ([key, value]) => this.saved[key as keyof QuotationDetails] !== value,
      )
    );
  }
  change(details: QuotationDetails, save: () => void) {
    this.details = details;
    clearTimeout(this.timer);
    this.timer = setTimeout(save, 350);
  }
  async flush(): Promise<void> {
    clearTimeout(this.timer);
    if (this.writing) {
      await this.writing;
      return this.flush();
    }
    if (!this.dirty || !this.canSave) return;
    const details = this.unacknowledged ?? this.details;
    this.unacknowledged = details;
    const create = !this.quote.number;
    const payload = {
      companyId: this.companyId,
      id: this.quote.id,
      version: this.version,
      details,
    };
    this.writing = (
      create
        ? requestJson<Quotation>('/quotations/new', payload).then((quote) => {
            this.quote = quote;
            return quote;
          })
        : requestJson<{ version: number }>('/quotations/save', payload)
    )
      .then((reply) => {
        this.unacknowledged = undefined;
        this.saved = details;
        this.version = reply.version;
      })
      .catch((error: unknown) => {
        if (create && error instanceof RequestError && error.status === 404)
          this.quote = { ...this.quote, id: crypto.randomUUID() };
        if (error instanceof RequestError && error.status < 500) this.unacknowledged = undefined;
        throw error;
      })
      .finally(() => {
        this.writing = undefined;
      });
    await this.writing;
    if (this.dirty) await this.flush();
  }
}
