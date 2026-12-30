import { useState } from 'react';
import type { ShopSummary } from '../../shared/odoo.js';
import { CheckTime, Icon } from '../components.js';
import { formatQuantity } from '../format.js';
import { useOdoo } from './OdooScreen.js';

const pageSize = 20;

export function OdooListings({
  shop,
  companyName,
  demo,
  readOnly,
  onBack,
  onOpenInventory,
  onChange,
}: {
  shop: ShopSummary;
  companyName?: string;
  demo: boolean;
  readOnly: boolean;
  onBack: () => void;
  onOpenInventory: (id?: number) => void;
  onChange: () => void;
}) {
  const { data, error, working, run } = useOdoo(true, shop.companyId, readOnly, shop.host);
  const [searchText, setSearchText] = useState('');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const terms = search.toLowerCase().split(/\s+/);
  const matches = (data?.rows ?? []).filter(({ product, missingFromCatalogue }) => {
    if (missingFromCatalogue) return false;
    const text = [product.name, product.reference, product.id].join(' ').toLowerCase();
    return (
      (!status || product.published === (status === 'published')) &&
      terms.every((term) => text.includes(term))
    );
  });
  const totalPages = Math.max(1, Math.ceil(matches.length / pageSize));
  const currentPage = Math.min(page, totalPages);
  const offset = (currentPage - 1) * pageSize;
  const problem = error || (data ? data.problem : shop.problem);
  const refreshing = working === 'preview';
  const loading = !data && !error;
  const retrying = working === 'status';
  return (
    <>
      <button className="text-button marketplace-back" onClick={onBack}>
        ← All marketplace accounts
      </button>
      <div className="page-heading heading-with-checks listing-heading">
        <div>
          <h1>{shop.host}</h1>
          <p>All Odoo listings, including those without a Tally mapping</p>
        </div>
        <div className="marketplace-refresh-note">
          <span
            className={`badge ${problem || shop.connectionCheckFailed ? 'badge-amber' : 'badge-green'}`}
          >
            {demo
              ? 'Sample simulation'
              : problem || shop.connectionCheckFailed
                ? 'Needs attention'
                : 'Connected'}
          </span>
        </div>
        <div className="source-check-times">
          <CheckTime
            source={`Odoo listings (${shop.host})`}
            action="Last refreshed"
            at={data?.catalogueCheckedAt ?? shop.catalogueCheckedAt}
            failed={data?.catalogueFailed ?? shop.catalogueFailed}
          />
        </div>
        <button
          className="button secondary"
          disabled={readOnly || !!working || !data}
          onClick={async () => {
            await run('preview');
            onChange();
          }}
        >
          <Icon name="refresh" className={refreshing ? 'spin' : ''} />
          {refreshing
            ? 'Refreshing listings…'
            : data?.catalogueFailed && !readOnly
              ? 'Retry refresh'
              : 'Refresh listings'}
        </button>
      </div>
      <div className="marketplace-help">
        <button className="text-button" disabled={!companyName} onClick={() => onOpenInventory()}>
          Open inventory{companyName ? ` for ${companyName}` : ''} <Icon name="arrow" />
        </button>
      </div>
      {problem && (
        <div className="message error" role="alert">
          <span>
            {problem}
            {data && ' Showing saved listings.'}
          </span>
          {!data && error && (
            <button
              className="button secondary"
              disabled={retrying}
              onClick={() => void run('status')}
            >
              {retrying ? 'Loading listings…' : 'Retry listings'}
            </button>
          )}
        </div>
      )}
      <section className="panel marketplace-listings" aria-label="Marketplace listings">
        <div className="marketplace-filters">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              setSearch(searchText.trim());
              setPage(1);
            }}
          >
            <label className="search-input">
              <Icon name="search" />
              <input
                aria-label="Search marketplace listings"
                placeholder="Search name, reference or product ID"
                value={searchText}
                onChange={(event) => setSearchText(event.target.value)}
              />
            </label>
            <button className="button secondary" type="submit">
              Search
            </button>
          </form>
          <label className="marketplace-status-filter">
            <span>Status</span>
            <select
              aria-label="Listing status"
              value={status}
              onChange={(event) => {
                setStatus(event.target.value);
                setPage(1);
              }}
            >
              <option value="">All statuses</option>
              <option value="published">Published</option>
              <option value="hidden">Hidden</option>
            </select>
          </label>
          {data && (
            <span>
              {matches.length} matching listing{matches.length === 1 ? '' : 's'}
            </span>
          )}
        </div>
        {(loading || retrying) && (
          <p className="marketplace-loading" role="status">
            Loading listings…
          </p>
        )}
        {data &&
          (matches.length ? (
            <div className="marketplace-table-scroll">
              <table className="marketplace-table odoo-listings-table">
                <thead>
                  <tr>
                    <th>Product</th>
                    <th>Listing status</th>
                    {data.syncQuantity && <th>Observed quantity</th>}
                    <th>Tally mapping</th>
                  </tr>
                </thead>
                <tbody>
                  {matches.slice(offset, offset + pageSize).map(({ product, link }) => (
                    <tr key={product.id}>
                      <td data-label="Product">
                        <div className="marketplace-product">
                          <div>
                            <strong>{product.name}</strong>
                            <small>
                              {[product.reference, `#${product.id}`].filter(Boolean).join(' · ')}
                            </small>
                          </div>
                        </div>
                      </td>
                      <td data-label="Listing status">
                        <span
                          className={`badge ${product.published ? 'badge-green' : 'badge-amber'}`}
                        >
                          {product.published ? 'Published' : 'Hidden'}
                        </span>
                      </td>
                      {data.syncQuantity && (
                        <td data-label="Observed quantity">{formatQuantity(product.quantity)}</td>
                      )}
                      <td data-label="Tally mapping">
                        {link ? (
                          <>
                            {link.itemName} - Set of {link.packSize ?? 1}
                          </>
                        ) : (
                          'Unmapped'
                        )}
                        {companyName && (
                          <div>
                            <button
                              className="text-button"
                              onClick={() => onOpenInventory(product.id)}
                            >
                              {readOnly ? 'View details' : link ? 'View mapping' : 'Map listing'}
                              <Icon name="arrow" />
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="marketplace-empty">
              <h2>No listings to show</h2>
              <p>
                {search || status
                  ? 'Try a different search or status filter.'
                  : 'Refresh listings to load this seller account’s marketplace catalogue.'}
              </p>
            </div>
          ))}
        {data && matches.length > 0 && (
          <div className="table-footer">
            <span>{`Listings ${offset + 1}–${Math.min(offset + pageSize, matches.length)} of ${matches.length}`}</span>
            <div className="marketplace-pagination" aria-label="Listing pages" role="navigation">
              <button
                className="button secondary"
                disabled={currentPage <= 1}
                onClick={() => setPage(currentPage - 1)}
              >
                Previous
              </button>
              <span>
                Page {currentPage} of {totalPages}
              </span>
              <button
                className="button secondary"
                disabled={currentPage >= totalPages}
                onClick={() => setPage(currentPage + 1)}
              >
                Next
              </button>
            </div>
          </div>
        )}
      </section>
    </>
  );
}
