/** The checkout number people see: Shopify `name` without its "#", else the external id. */
export const checkoutNumber = (displayName: string | null, externalId: string): string =>
  displayName?.replace(/^#/, '').trim() || externalId;
