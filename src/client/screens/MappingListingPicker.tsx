import { marketplaceName } from '../../shared/marketplaces.js';
import { MarketplaceSeller } from '../MarketplaceSeller.js';
import type { Listing, SellerAccount, StockItem } from '../../shared/contracts.js';
import { SearchablePicker } from '../SearchablePicker.js';
import { searchMappingListings, suggestedMappingListings } from '../mapping-search.js';

function ListingDetails({ listing, provider }: { listing: Listing; provider?: string }) {
  const hasTitle = listing.title.trim() && listing.title.trim() !== listing.sku.trim();
  return (
    <span className="mapping-listing-details">
      <strong>{hasTitle ? listing.title : <>Seller SKU {listing.sku}</>}</strong>
      <span className="mapping-listing-meta">
        {hasTitle && (
          <span>
            <b>Seller SKU</b> {listing.sku}
          </span>
        )}
        {listing.location ? (
          <span>
            <b>Location</b> {listing.location}
          </span>
        ) : (
          <span>
            {provider ?? 'The marketplace'} has not reported stock at a pickup location for this
            SKU.
          </span>
        )}
        {listing.location && !listing.observedAt && (
          <span>Refresh listings to verify this location.</span>
        )}
      </span>
      {(listing.productId || listing.marketplaceListingId) && (
        <span className="mapping-listing-meta">
          {listing.productId && (
            <span>
              <b>FSN (product ID)</b> {listing.productId}
            </span>
          )}
          {listing.marketplaceListingId && (
            <span>
              <b>Listing ID</b> {listing.marketplaceListingId}
            </span>
          )}
        </span>
      )}
    </span>
  );
}

export function MappingListingPicker({
  listings,
  item,
  account,
  selected,
  onChoose,
  busy,
}: {
  listings: Listing[];
  item?: StockItem;
  account?: SellerAccount;
  selected?: Listing;
  onChoose: (id: string) => void;
  busy: boolean;
}) {
  return (
    <ListingPicker
      listings={listings}
      item={item}
      selected={selected}
      onChoose={onChoose}
      busy={busy}
      seller={<MarketplaceSeller account={account} />}
      placeholder="SKU, title, FSN or listing ID"
      emptyMessage="No matching listings. Try another SKU, title, FSN or listing ID."
      getLabel={(listing) => [listing.sku, listing.location].filter(Boolean).join(' · ')}
      details={(listing) => (
        <ListingDetails listing={listing} provider={marketplaceName(account?.marketplace)} />
      )}
    />
  );
}
export function ListingPicker<T extends import('../mapping-search.js').MappingCandidate>({
  listings,
  item,
  selected,
  onChoose,
  busy,
  seller,
  placeholder,
  emptyMessage,
  getLabel,
  details,
}: {
  listings: T[];
  item?: StockItem;
  selected?: T;
  onChoose: (id: string) => void;
  busy: boolean;
  seller: React.ReactNode;
  placeholder: string;
  emptyMessage: string;
  getLabel: (listing: T) => string;
  details: (listing: T) => React.ReactNode;
}) {
  const suggested = item ? suggestedMappingListings(listings, item) : [];
  const suggestedIds = new Set(suggested.map((listing) => listing.id));
  const browseOrder = [
    ...suggested,
    ...listings.filter((listing) => !suggestedIds.has(listing.id)),
  ];

  return (
    <div className="mapping-picker">
      <div className="mapping-picker-heading">{seller}</div>
      <SearchablePicker
        label="Listing"
        placeholder={placeholder}
        options={listings}
        selected={selected}
        getId={(listing) => listing.id}
        getLabel={getLabel}
        onSelect={onChoose}
        disabled={busy}
        filterOptions={(options, query) =>
          query.trim() ? searchMappingListings(options, query) : browseOrder
        }
        groupLabel={(listing, query) => {
          if (query.trim()) return 'Search results';
          if (suggestedIds.has(listing.id)) return 'Possible matches for this item';
          return suggested.length ? 'Other unmapped listings' : 'Unmapped listings';
        }}
        renderOption={details}
        emptyMessage={emptyMessage}
        pageSize={10}
        moreLabel="Show more listings"
      />
      {selected && (
        <div className="mapping-selected" role="group" aria-label="Selected listing">
          {details(selected)}
        </div>
      )}
    </div>
  );
}
