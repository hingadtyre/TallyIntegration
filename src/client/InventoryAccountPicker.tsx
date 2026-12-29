import { useEffect, useState } from 'react';
import type { Snapshot } from '../shared/contracts.js';
import { SearchablePicker } from './SearchablePicker.js';
import { marketplaceName } from '../shared/marketplaces.js';
import { MarketplaceLogo, OdooLogo } from './MarketplaceSeller.js';
import { Icon } from './components.js';

export const noMarketplace = 'inventory:no-marketplace';

export function shopId(host: string) {
  return 'odoo:' + host;
}
function choices(state: Snapshot, companyId: string) {
  const accounts = state.accounts.map((a) => {
    let length = 8;
    const duplicates = state.accounts.filter((other) => other.id !== a.id && other.name === a.name);
    while (
      length < a.id.length &&
      duplicates.some((other) => other.id.slice(0, length) === a.id.slice(0, length))
    )
      length++;
    return {
      id: a.id,
      host: '',
      platform: marketplaceName(a.marketplace) ?? 'Flipkart',
      name: duplicates.length ? a.name + ' - ' + a.id.slice(0, length) : a.name,
      problem: a.connectionCheckFailed || a.lastRefreshFailed,
      icon: <MarketplaceLogo marketplace={a.marketplace} />,
    };
  });
  for (const shop of state.shops ?? [])
    if (shop.companyId === companyId)
      accounts.push({
        id: shopId(shop.host),
        host: shop.host,
        platform: 'Odoo',
        name: shop.host,
        problem: !!shop.problem || !!shop.connectionCheckFailed,
        icon: <OdooLogo compact />,
      });
  return accounts;
}
function storageKey(state: Snapshot | null, company: string) {
  return (
    'stockbridge.inventory.account.' +
    JSON.stringify([state?.mode, state?.preferenceScope, company])
  );
}
function readPreference(key: string) {
  try {
    return window.localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}
function remember(key: string, id: string) {
  try {
    window.localStorage.setItem(key, id);
  } catch {
    /* Selection still works in this tab. */
  }
}
export function useOrderSeller(
  state: Snapshot | null,
  company: string,
  selected: string,
  inventory: string,
) {
  const key = storageKey(state, company) + '.orders';
  const valid = (id: string) => state?.accounts.find((a) => a.id === id)?.id;
  const seller =
    valid(selected) ??
    valid(inventory) ??
    valid(readPreference(key)) ??
    state?.accounts[0]?.id ??
    '';
  useEffect(() => {
    if (seller) remember(key, seller);
  }, [seller, key]);
  return seller;
}
export function useInventoryAccount(state: Snapshot | null, company: string) {
  const [current, setCurrent] = useState<Record<string, string>>({});
  const accounts = state ? choices(state, company) : [];
  const key = storageKey(state, company);
  const saved = current[key] ?? readPreference(key);
  const selection =
    saved === noMarketplace
      ? saved
      : (accounts.find((a) => a.id === saved)?.id ?? (accounts.length === 1 ? accounts[0].id : ''));
  // Pin the sole seller before another tab or a background refresh adds accounts.
  useEffect(() => {
    if (selection && current[key] !== selection) {
      setCurrent((old) => ({ ...old, [key]: selection }));
      remember(key, selection);
    }
  }, [current, selection, key]);
  function choose(next: string, target = company) {
    const k = storageKey(state, target);
    setCurrent((old) => ({ ...old, [k]: next }));
    remember(k, next);
  }
  const id = selection === noMarketplace ? '' : selection;
  return { id, selection, choose, host: accounts.find((a) => a.id === id)?.host ?? '' };
}

export function InventoryAccountPicker({
  state,
  companyId,
  selectedId,
  allowNoMarketplace = false,
  inputId,
  onSelect,
  onAdd,
  disabled,
}: {
  state: Snapshot;
  companyId: string;
  selectedId: string;
  allowNoMarketplace?: boolean;
  inputId: string;
  onSelect: (id: string) => void;
  onAdd: () => void;
  disabled: boolean;
}) {
  const accounts = choices(state, companyId);
  if (allowNoMarketplace)
    accounts.push({
      id: noMarketplace,
      host: '',
      name: 'No marketplace',
      platform: '',
      icon: <Icon name="database" />,
      problem: false,
    });
  const selected = accounts.find((a) => a.id === selectedId);
  if (!state.viewer && !state.hostedReadOnly)
    accounts.push({
      id: '',
      host: '',
      name: 'Add account',
      platform: '',
      icon: <Icon name="plus" />,
      problem: false,
    });
  return (
    <div className="account-select inventory-accounts">
      <SearchablePicker
        inputId={inputId}
        openOnFocus={false}
        label="Seller account"
        placeholder={accounts.length ? 'Choose seller account' : 'No seller account'}
        options={accounts}
        selected={selected}
        getId={(a) => a.id}
        getLabel={(a) => a.name}
        selectedIcon={selected?.icon}
        filterOptions={(rows, q) =>
          rows.filter((a) =>
            (a.platform + ' ' + a.name).toLowerCase().includes(q.trim().toLowerCase()),
          )
        }
        renderOption={(a) => (
          <span className={a.id ? 'inventory-seller' : 'inventory-seller add-account'}>
            {a.icon}
            {a.platform && <strong aria-hidden="true">{a.platform}</strong>} <span>{a.name}</span>
            {a.problem && <small>Needs attention</small>}
          </span>
        )}
        emptyMessage="No matching seller accounts."
        disabled={disabled || !accounts.length}
        onSelect={(id) => (!id ? onAdd() : onSelect(id))}
      />
    </div>
  );
}
