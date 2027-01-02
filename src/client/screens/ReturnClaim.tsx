import { saleDay } from '../../domain/sale-day.js';
import {
  claimLabels,
  maxReturnReference,
  pendingClaim,
  rupeesToPaise,
  type ReturnFollowUp,
  type SavedReturn,
  type SpfClaim,
} from '../../shared/returns.js';
import { formatIndiaDay } from '../format.js';

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const money = (paise: number) => inr.format(paise / 100);
const entry = (paise?: number) => (paise === undefined ? '' : String(paise / 100));

export function claimDraft(row: SavedReturn) {
  const { claim, manualSellingPricePaise, orderPayoutPaise } = row.followUp ?? {};
  return {
    status: claim?.status ?? ('' as const),
    id: claim?.id ?? '',
    submittedOn: claim?.submittedOn ?? '',
    nextFollowUpOn: claim?.nextFollowUpOn ?? '',
    rejectionClosed: !!claim?.rejectionClosed,
    settledOn: claim?.settledOn ?? '',
    payment: entry(claim?.amountPaise),
    price: entry(manualSellingPricePaise),
    payout: entry(orderPayoutPaise),
  };
}

type Draft = ReturnType<typeof claimDraft>;

export function claimChanges(draft: Draft, row: SavedReturn): ReturnFollowUp {
  const result: ReturnFollowUp = {};
  if (draft.price) result.manualSellingPricePaise = rupeesToPaise(draft.price);
  if (draft.payout) result.orderPayoutPaise = rupeesToPaise(draft.payout);
  if (!draft.status) return result;
  const claim: SpfClaim = { status: draft.status };
  if (draft.status === 'rejected' && draft.rejectionClosed) claim.rejectionClosed = true;
  if (draft.id.trim()) claim.id = draft.id.trim();
  if (draft.submittedOn) claim.submittedOn = draft.submittedOn;
  if (draft.nextFollowUpOn) claim.nextFollowUpOn = draft.nextFollowUpOn;
  // Only a confirmed payment can create a settlement. Keep it as history on reopening.
  const previous = row.followUp?.claim;
  const settledOn = draft.status === 'settled' ? draft.settledOn : previous?.settledOn;
  const amount = draft.status === 'settled' ? rupeesToPaise(draft.payment) : previous?.amountPaise;
  if (settledOn) claim.settledOn = settledOn;
  if (amount !== undefined) claim.amountPaise = amount;
  result.claim = claim;
  return result;
}

function SellingPrice({ row }: { row: SavedReturn }) {
  const manual = row.followUp?.manualSellingPricePaise;
  const value = row.sellingPricePaise ?? manual;
  if (value === undefined) return null;
  return (
    <div className="field return-money">
      <span>
        Item selling price · {row.sellingPricePaise === undefined ? 'Seller' : 'Flipkart'}
      </span>
      <strong>{money(value)}</strong>
      {manual !== undefined && manual !== value && <span>Seller entered {money(manual)}</span>}
    </div>
  );
}

function Payment({ claim }: { claim: SpfClaim }) {
  if (!claim.settledOn) return null;
  return (
    <span>
      {claim.status === 'settled' ? 'SPF settled' : 'Previous settlement'} on{' '}
      {formatIndiaDay(claim.settledOn)}
      {claim.amountPaise !== undefined && ' · ' + money(claim.amountPaise)}
    </span>
  );
}

export function SavedClaim({ row }: { row: SavedReturn }) {
  const { claim, orderPayoutPaise } = row.followUp ?? {};
  return (
    <div className="return-claim">
      <strong>{claim ? 'SPF · ' + claimLabels[claim.status] : 'No SPF claim recorded'}</strong>
      {claim?.id && <span>Claim ID · {claim.id}</span>}
      {claim?.submittedOn && <span>Submitted {formatIndiaDay(claim.submittedOn)}</span>}
      {claim?.rejectionClosed && <span>Claim follow-up stopped</span>}
      {claim?.nextFollowUpOn && pendingClaim(row) && (
        <span>Next follow-up {formatIndiaDay(claim.nextFollowUpOn)}</span>
      )}
      {claim && <Payment claim={claim} />}
      <SellingPrice row={row} />
      {orderPayoutPaise !== undefined && <span>Order payout · {money(orderPayoutPaise)}</span>}
    </div>
  );
}

function Amount({
  label,
  value,
  change,
}: {
  label: string;
  value: string;
  change: (value: string) => void;
}) {
  const invalid = !!value && rupeesToPaise(value) === undefined;
  return (
    <label className="field">
      <span>{label} (₹)</span>
      <input
        inputMode="decimal"
        maxLength={13}
        pattern="[0-9]{1,10}([.][0-9]{1,2})?"
        aria-invalid={invalid}
        value={value}
        onChange={(e) => change(e.target.value)}
      />
      {invalid && (
        <span role="alert" className="text-danger">
          Use up to 10 digits and 2 decimal places.
        </span>
      )}
    </label>
  );
}

interface Props {
  row: SavedReturn;
  today: string;
  draft: Draft;
  onChange: (value: Draft) => void;
}

export function ClaimEditor({ row, today, draft, onChange }: Props) {
  const created = saleDay(row.createdDate);
  const saved = row.followUp?.claim;
  const settling = draft.status === 'settled';
  const invalidReminder = !!draft.nextFollowUpOn && draft.nextFollowUpOn < draft.submittedOn;
  function update(changes: Partial<Draft>) {
    onChange({ ...draft, ...changes });
  }
  return (
    <div className="return-claim">
      <div className="return-claim-fields">
        <label className="field">
          <span>SPF claim status</span>
          <select
            value={draft.status}
            onChange={(e) => {
              const status = e.target.value as Draft['status'];
              update({
                status,
                rejectionClosed: false,
                settledOn: status === 'settled' ? draft.settledOn || today : draft.settledOn,
              });
            }}
          >
            <option value="">No claim</option>
            {Object.entries(claimLabels).map(([key, label]) => (
              <option value={key} key={key}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {draft.status && (
          <>
            <label className="field">
              <span>Claim ID</span>
              <input
                maxLength={maxReturnReference}
                value={draft.id}
                onChange={(e) => update({ id: e.target.value })}
              />
            </label>
            <label className="field">
              <span>Submission date (India)</span>
              <input
                type="date"
                min={created}
                max={settling ? today : (saved?.settledOn ?? today)}
                value={draft.submittedOn}
                onChange={(e) => update({ submittedOn: e.target.value })}
              />
            </label>
            {settling && (
              <label className="field">
                <span>Settlement date (India)</span>
                <input
                  type="date"
                  required
                  min={draft.submittedOn || created}
                  max={today}
                  value={draft.settledOn}
                  onChange={(e) => update({ settledOn: e.target.value })}
                />
              </label>
            )}
            {(!settling || invalidReminder) && (
              <label className="field">
                <span>Next follow-up (India)</span>
                <input
                  type="date"
                  disabled={draft.rejectionClosed && !invalidReminder}
                  min={draft.submittedOn || created}
                  max="9999-12-31"
                  value={draft.nextFollowUpOn}
                  onChange={(e) => update({ nextFollowUpOn: e.target.value })}
                />
                {invalidReminder && (
                  <span role="alert" className="text-danger">
                    Clear this date or choose one on or after submission.
                  </span>
                )}
              </label>
            )}
          </>
        )}
        {row.sellingPricePaise !== undefined ? (
          <SellingPrice row={row} />
        ) : (
          <Amount
            label="Item selling price"
            value={draft.price}
            change={(price) => update({ price })}
          />
        )}
        <Amount label="Order payout" value={draft.payout} change={(payout) => update({ payout })} />
        {settling && (
          <Amount
            label="SPF payment"
            value={draft.payment}
            change={(payment) => update({ payment })}
          />
        )}
      </div>
      {draft.status === 'rejected' && (
        <label className="return-check">
          <input
            type="checkbox"
            checked={draft.rejectionClosed}
            onChange={(e) => update({ rejectionClosed: e.target.checked })}
          />
          Stop following up on this rejection
        </label>
      )}
      {draft.status === 'approved' && (
        <span>Payment pending. Choose Settled once you receive it.</span>
      )}
      {settling &&
        (saved?.status === 'settled' ? (
          <span>Choose another status to reopen the claim and keep its payment details.</span>
        ) : (
          <span>
            Confirm only after payment arrives. Settlement closes the return and keeps your
            receipts.
          </span>
        ))}
      {draft.status && !settling && saved?.settledOn && (
        <Payment claim={{ ...saved, status: draft.status }} />
      )}
      {!draft.status && saved && (
        <span className="text-danger">Removing this claim clears its details and payment.</span>
      )}
    </div>
  );
}
