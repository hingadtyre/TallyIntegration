import { randomUUID } from 'node:crypto';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateTallyUrl } from '../adapters/tally.js';
import type { Settings, Snapshot } from '../shared/contracts.js';
import { recordActivity } from './activity.js';
import type { Store } from './store.js';
import { InputError, requireText, requireWholeNumber } from './validation.js';
import { isFullyQualifiedPath } from './filesystem-path.js';

function validateSettings(value: unknown): Settings {
  if (!value || typeof value !== 'object') throw new InputError('Settings are required.');
  const input = value as Record<string, unknown>;
  let tallyUrl: string;
  try {
    tallyUrl = validateTallyUrl(requireText(input.tallyUrl, 'Tally address'));
  } catch {
    throw new InputError(
      'Tally needs a local HTTP or HTTPS address, such as http://127.0.0.1:9000/.',
    );
  }
  const settings: Settings = {
    tallyUrl,
    tallySeconds: requireWholeNumber(input.tallySeconds, 'Tally stock interval', 5, 86400),
    marketplaceSeconds: requireWholeNumber(
      input.marketplaceSeconds,
      'Marketplace orders interval',
      30,
      86400,
    ),
    catalogSeconds: requireWholeNumber(input.catalogSeconds, 'Listings interval', 60, 86400),
    backupFolder: requireText(input.backupFolder, 'Backup folder'),
  };
  if (!isFullyQualifiedPath(settings.backupFolder, true))
    throw new InputError(
      'Use a fully qualified backup folder path with a drive letter or network share on Windows.',
    );
  const probe = join(settings.backupFolder, `.stockbridge-write-check-${randomUUID()}`);
  try {
    mkdirSync(settings.backupFolder, { recursive: true });
    writeFileSync(probe, 'write check', { flag: 'wx' });
    unlinkSync(probe);
  } catch {
    throw new InputError(
      'The backup folder must be a writable directory. Previous settings were retained.',
    );
  }
  return settings;
}

export function invalidateTallyObservations(state: Snapshot, message: string): void {
  state.connection.tally = 'not-checked';
  state.connection.lastChecked = null;
  state.connection.message = message;
  // A selected-company refresh must not validate another company's old-source stock.
  const tallyCompanies = state.companies.filter((company) => company.source === 'tally');
  const tallyCompanyIds = new Set(tallyCompanies.map((company) => company.id));
  for (const company of tallyCompanies) {
    company.lastSuccess = null;
    company.stockIssue = 'not-checked';
  }
  for (const item of state.items) {
    if (!tallyCompanyIds.has(item.companyId)) continue;
    if (item.observedAt !== null) item.version++;
    item.observedAt = null;
  }
  for (const draft of state.proposals) draft.itemVersion = -1;
}

export function saveSettings(store: Store, input: unknown) {
  const settings = validateSettings(input);
  return store.update((state) => {
    const sourceChanged = validateTallyUrl(state.settings.tallyUrl) !== settings.tallyUrl;
    if (sourceChanged)
      invalidateTallyObservations(state, 'Tally address changed. Refresh required.');
    state.settings = settings;
    recordActivity(state, 'settings-saved', 'Local connection, refresh and backup settings saved.');
    const { tallySeconds, marketplaceSeconds, catalogSeconds } = settings;
    return { sourceChanged, intervals: { tallySeconds, marketplaceSeconds, catalogSeconds } };
  });
}
