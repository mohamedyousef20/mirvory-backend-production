// utils/whatsappConfirmationStatus.js
// The confirmation lifecycle rules, kept out of the controllers so they can be
// unit-tested and so the API and the admin panel share one definition.

export const CONFIRMATION_STATUS = Object.freeze({
  PENDING: "pending_confirmation",
  CONFIRMED: "confirmed",
  CANCELLED_BY_CUSTOMER: "cancelled_by_customer",
  NO_RESPONSE: "no_response",
  SHIPPED: "shipped",
  DELIVERED: "delivered",
  RETURNED: "returned",
  REFUSED: "refused",
});

export const CONFIRMATION_STATUS_VALUES = Object.freeze(Object.values(CONFIRMATION_STATUS));

/** Statuses a customer button tap may still change. After shipping the parcel, it is the admin's call. */
export const CUSTOMER_CHANGEABLE = Object.freeze([
  CONFIRMATION_STATUS.PENDING,
  CONFIRMATION_STATUS.NO_RESPONSE,
  CONFIRMATION_STATUS.CONFIRMED,
]);

/** Only a confirmed order may be handed to the courier. */
export function canShip(confirmationStatus) {
  return confirmationStatus === CONFIRMATION_STATUS.CONFIRMED;
}

export function canCustomerChange(confirmationStatus) {
  return CUSTOMER_CHANGEABLE.includes(confirmationStatus);
}

/** Maps the legacy deliveryStatus onto the confirmation status, keeping customer facts intact. */
export function confirmationFromDelivery({ deliveryStatus, current } = {}) {
  const c = current || CONFIRMATION_STATUS.PENDING;
  switch (deliveryStatus) {
    case "shipped":
      return CONFIRMATION_STATUS.SHIPPED;
    case "delivered":
      return CONFIRMATION_STATUS.DELIVERED;
    case "cancelled":
      // A cancellation the customer asked for stays theirs; anything else is a refusal.
      return c === CONFIRMATION_STATUS.CANCELLED_BY_CUSTOMER
        ? CONFIRMATION_STATUS.CANCELLED_BY_CUSTOMER
        : CONFIRMATION_STATUS.REFUSED;
    case "pending":
      // Admin pulled the order back from shipping: it is confirmed again, not pending.
      return [CONFIRMATION_STATUS.SHIPPED, CONFIRMATION_STATUS.REFUSED].includes(c)
        ? CONFIRMATION_STATUS.CONFIRMED
        : c;
    default:
      return c;
  }
}

/**
 * Which follow-up (if any) is due for an order that is still waiting on the customer.
 * Returns "reminder" | "no_response" | null.
 */
export function dueFollowUp({ confirmationStatus, createdAt, reminderSentAt, now = new Date(), reminderHours = 12, noResponseHours = 24 } = {}) {
  if (![CONFIRMATION_STATUS.PENDING, CONFIRMATION_STATUS.NO_RESPONSE].includes(confirmationStatus)) return null;
  if (!createdAt) return null;
  const ageHours = (new Date(now).getTime() - new Date(createdAt).getTime()) / 36e5;
  if (!Number.isFinite(ageHours) || ageHours < 0) return null;

  if (confirmationStatus === CONFIRMATION_STATUS.PENDING) {
    if (ageHours >= noResponseHours) return "no_response";
    if (ageHours >= reminderHours && !reminderSentAt) return "reminder";
    return null;
  }
  // Already marked no_response: nothing further is sent automatically.
  return null;
}

/** Human labels for the admin panel (Arabic first, English second). */
export const CONFIRMATION_LABELS = Object.freeze({
  [CONFIRMATION_STATUS.PENDING]: { ar: "بانتظار التأكيد", en: "Awaiting confirmation" },
  [CONFIRMATION_STATUS.CONFIRMED]: { ar: "مؤكد", en: "Confirmed" },
  [CONFIRMATION_STATUS.CANCELLED_BY_CUSTOMER]: { ar: "ألغى العميل", en: "Cancelled by customer" },
  [CONFIRMATION_STATUS.NO_RESPONSE]: { ar: "لا يوجد رد", en: "No response" },
  [CONFIRMATION_STATUS.SHIPPED]: { ar: "تم الشحن", en: "Shipped" },
  [CONFIRMATION_STATUS.DELIVERED]: { ar: "تم التوصيل", en: "Delivered" },
  [CONFIRMATION_STATUS.RETURNED]: { ar: "مرتجع", en: "Returned" },
  [CONFIRMATION_STATUS.REFUSED]: { ar: "مرفوض عند الاستلام", en: "Refused" },
});
