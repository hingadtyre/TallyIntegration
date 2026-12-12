import { FlipkartListingError, FlipkartListingsClient } from '../adapters/flipkart-listings.js';
/** Every hosted marketplace write, including scheduler retries, passes this final publishing gate. */
export class HostedListingsClient extends FlipkartListingsClient {
  constructor(private readonly canPublish: () => boolean) {
    super();
  }
  private requirePublisher() {
    if (!this.canPublish())
      throw new FlipkartListingError('Hosted marketplace publishing is paused for this workspace.');
  }
  override async updateStock(...args: Parameters<FlipkartListingsClient['updateStock']>) {
    this.requirePublisher();
    return super.updateStock(...args);
  }
  override async updatePrice(...args: Parameters<FlipkartListingsClient['updatePrice']>) {
    this.requirePublisher();
    return super.updatePrice(...args);
  }
}
