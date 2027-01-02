import type { SellerAccount } from '../shared/contracts.js';

import { marketplaceBrand } from '../shared/marketplaces.js';
import { SearchablePicker } from './SearchablePicker.js';

type Marketplace = SellerAccount['marketplace'];

export function OdooLogo({
  compact = false,
  decorative = false,
}: {
  compact?: boolean;
  decorative?: boolean;
}) {
  if (compact) {
    return (
      <span
        className="odoo-mark"
        role={decorative ? undefined : 'img'}
        aria-label={decorative ? undefined : 'Odoo'}
      />
    );
  }
  return <img className="odoo-logo" src="/odoo.png" alt={decorative ? '' : 'Odoo'} width={44} />;
}

export function MarketplaceLogo({
  marketplace,
  size = 16,
}: {
  marketplace?: Marketplace;
  size?: number;
}) {
  const brand = marketplaceBrand(marketplace);
  return brand ? (
    <img src={brand.logo} alt={brand.name} title={brand.name} width={size} height={size} />
  ) : null;
}

export function MarketplaceSeller({
  account,
}: {
  account?: { name: string; marketplace?: Marketplace };
}) {
  if (!account) return <>Seller account unavailable</>;
  return (
    <span className="inventory-seller" title={account.name}>
      <MarketplaceLogo marketplace={account.marketplace} /> {account.name}
    </span>
  );
}

export function sellerLabel(account: SellerAccount, accounts: SellerAccount[]) {
  const duplicates = accounts.filter(
    (other) => other.id !== account.id && other.name === account.name,
  );
  if (!duplicates.length) return account.name;
  let length = 8;
  while (
    length < account.id.length &&
    duplicates.some((other) => other.id.slice(0, length) === account.id.slice(0, length))
  )
    length++;
  return account.name + ' - ' + account.id.slice(0, length);
}

export function SellerAccountPicker({
  accounts,
  selected,
  onSelect,
  inputId,
}: {
  accounts: SellerAccount[];
  selected?: SellerAccount;
  onSelect: (id: string) => void;
  inputId?: string;
}) {
  return (
    <div className="account-select">
      <SearchablePicker
        inputId={inputId}
        openOnFocus={false}
        label="Seller account"
        placeholder={accounts.length ? 'Choose seller account' : 'No seller account'}
        options={accounts}
        selected={selected}
        getId={(seller) => seller.id}
        getLabel={(seller) => sellerLabel(seller, accounts)}
        selectedIcon={
          selected?.marketplace && <MarketplaceLogo marketplace={selected.marketplace} />
        }
        renderOption={(seller) => (
          <MarketplaceSeller account={{ ...seller, name: sellerLabel(seller, accounts) }} />
        )}
        emptyMessage="No matching seller accounts."
        disabled={!accounts.length}
        onSelect={onSelect}
      />
    </div>
  );
}
