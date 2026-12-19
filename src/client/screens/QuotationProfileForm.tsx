import { useLayoutEffect, useState } from 'react';
import { errorMessage } from '../api.js';
import { Icon } from '../components.js';
import type { QuotationProfile } from '../../shared/quotation.js';

async function readLogo(file: File) {
  if (!['image/png', 'image/jpeg'].includes(file.type) || file.size > 8_000_000)
    throw new Error('Choose a PNG or JPEG logo under 8 MB.');
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 480 / bitmap.width, 240 / bitmap.height);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('The logo could not be opened.');
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  } finally {
    bitmap.close();
  }
}

export default function QuotationProfileForm({
  profile,
  onDirty,
  onSave,
  onCancel,
}: {
  profile: QuotationProfile;
  onDirty: (value: boolean) => void;
  onSave: (profile: QuotationProfile) => Promise<void>;
  onCancel?: () => void;
}) {
  const [value, setValue] = useState(profile);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dirty = (Object.keys(profile) as (keyof QuotationProfile)[]).some(
    (key) => value[key] !== profile[key],
  );
  useLayoutEffect(() => {
    if (!dirty) return;
    onDirty(true);
    function beforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = '';
    }
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      onDirty(false);
    };
  }, [dirty, onDirty]);
  return (
    <form
      className="panel quotation-profile"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError('');
        try {
          await onSave(value);
        } catch (err) {
          setError(errorMessage(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="section-intro">
        <div>
          <h2>Business details</h2>
          <p>These details appear on quotations for this company</p>
        </div>
      </div>
      <fieldset disabled={busy} className="quote-fields">
        {(
          [
            ['name', 'Printed business name'],
            ['address', 'Business address'],
            ['terms', 'Default terms'],
            ['phone', 'Phone'],
            ['email', 'Email'],
            ['gstin', 'GSTIN'],
          ] as const
        ).map(([key, label]) => (
          <label key={key} className={'field profile-' + key}>
            <span>
              {label}
              {key === 'name' && <small aria-hidden="true"> · Required</small>}
            </span>
            {key === 'address' || key === 'terms' ? (
              <textarea
                maxLength={2000}
                value={value[key]}
                onChange={(e) => setValue({ ...value, [key]: e.target.value })}
              />
            ) : (
              <input
                required={key === 'name'}
                aria-label={label}
                maxLength={2000}
                type={key === 'email' ? 'email' : 'text'}
                value={value[key]}
                onChange={(e) => setValue({ ...value, [key]: e.target.value })}
              />
            )}
          </label>
        ))}
        <label className="field profile-logo">
          <span>Company logo (optional)</span>
          <input
            type="file"
            accept="image/png,image/jpeg"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              if (!file) return;
              setBusy(true);
              setError('');
              try {
                const logo = await readLogo(file);
                setValue((v) => ({ ...v, logo }));
              } catch (err) {
                setError(errorMessage(err));
              } finally {
                setBusy(false);
              }
            }}
          />
          <small>PNG or JPEG · Up to 8 MB</small>
        </label>
        {value.logo && (
          <div>
            <img className="quote-logo" src={value.logo} alt="Company logo" />
            <button
              className="text-button"
              type="button"
              onClick={() => setValue({ ...value, logo: '' })}
            >
              Remove logo
            </button>
          </div>
        )}
      </fieldset>
      {error && (
        <p role="alert" className="message error">
          {error}
        </p>
      )}
      <div className="quote-actions">
        <small>You can update these details later</small>
        {onCancel && (
          <button className="button secondary" type="button" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
        )}
        <button className="button primary" disabled={busy}>
          <Icon name="check" />
          Save business details
        </button>
      </div>
    </form>
  );
}
