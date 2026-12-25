import assert from 'node:assert/strict';
import test from 'node:test';
import { render, screen } from '../../support/client-dom.js';
import { initialState } from '../../../src/server/seed.js';
import { CalculationFeedback } from '../../../src/client/screens/CalculationFeedback.js';
import { formatDateTime } from '../../../src/client/format.js';

test('Calculate shows the oldest input times and warns about old data and outages', () => {
  const state = initialState('demo', 'unused');
  const now = new Date().toISOString();
  const tallyAt = new Date(Date.now() - 3600000).toISOString();
  const ordersAt = new Date(Date.now() - 7200000).toISOString();
  const results = (fallback: boolean) => (
    <CalculationFeedback
      state={state}
      busy={false}
      reviewDraftIds={new Set()}
      onFixPack={() => {}}
      rows={[
        { listingId: 'listing-1', status: 'ready', inputs: { tallyAt, ordersAt: now, fallback } },
        {
          listingId: 'listing-2',
          status: 'ready',
          inputs: { tallyAt: now, ordersAt, fallback: false },
        },
      ]}
    />
  );
  const view = render(results(false));
  const text = screen.getByText(/Saved inputs/).textContent!;
  assert.ok(text.includes('Oldest Tally stock ' + formatDateTime(tallyAt)));
  assert.ok(text.includes('Oldest orders checked through ' + formatDateTime(ordersAt)));
  assert.ok(text.includes('older than the scheduled interval'));
  view.rerender(results(true));
  assert.ok(
    screen.getByText(
      /A source was unavailable.*older than the scheduled interval.*Refresh inventory/,
    ),
  );
});
