// Allowed quality tiers for a product. '' means "no tier set" (nothing shown on the site).
// Keep in sync with the frontend list in lib/product-tiers.ts. To go from three tiers to two, remove one value here.
export const PRODUCT_TIERS = ['mirror', 'premium', 'import'];
export const isValidTier = (v) => v === '' || PRODUCT_TIERS.includes(v);
export const TIER_NOTE_MAX = 200;
