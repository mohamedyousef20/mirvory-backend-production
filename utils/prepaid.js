// Percentage discount for paying in advance (InstaPay / wallet transfer now, card later).
// It comes off the merchandise only: shipping is never discounted and the total never goes below the shipping fee.
export const PREPAID_METHODS = ['instapay', 'wallet', 'card'];

export const prepaidDiscountPercent = () => {
  const v = Number(process.env.PREPAID_DISCOUNT_PERCENT);
  return Number.isFinite(v) && v >= 0 ? v : 5;
};

/** @param merchandisePiasters order total minus shipping, after every other discount (integer piasters) */
export const prepaidDiscountPiasters = (paymentMethod, merchandisePiasters) => {
  if (!PREPAID_METHODS.includes(paymentMethod)) return 0;
  const base = Math.max(0, Math.round(merchandisePiasters || 0));
  return Math.min(Math.round((base * prepaidDiscountPercent()) / 100), base);
};
