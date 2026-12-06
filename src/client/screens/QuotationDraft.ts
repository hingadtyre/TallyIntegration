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
    private quote: Quotation,
  ) {
    this.saved = this.details = quote.details;
    this.version = quote.version;
  }
  get dirty() {
    return this.saved !== this.details;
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
    if (!this.dirty) return;
    const details = this.unacknowledged ?? this.details;
    this.unacknowledged = details;
    this.writing = requestJson<{ version: number }>('/quotations/save', {
      companyId: this.companyId,
      id: this.quote.id,
      version: this.version,
      details,
    })
      .then((reply) => {
        this.unacknowledged = undefined;
        this.saved = details;
        this.version = reply.version;
      })
      .catch((error: unknown) => {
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
