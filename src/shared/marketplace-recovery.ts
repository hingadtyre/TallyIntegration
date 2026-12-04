/** The exact destination and quantities the seller can approve for this review. */
export interface MarketplaceStockRecoveryReview {
  reviewId: string;
  sku: string;
  locationId: string;
  observed: number;
  /** Null when the seller can only accept the observed standalone marketplace stock. */
  quantity: number | null;
}
