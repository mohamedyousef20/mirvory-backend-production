import mongoose from "mongoose";
import crypto from "crypto";

const orderSchema = new mongoose.Schema({
  orderNumber: { type: String, unique: true, index: true },

  // buyer is optional for guest orders (buyer = sentinel ObjectId 000000000000000000000001)
  buyer: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },

  // Flag to distinguish guest orders
  isGuest: { type: Boolean, default: false },

  items: [{
    product: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true
    },

    seller: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true
    },

    quantity: {
      type: Number,
      required: true
    },

    price: {
      type: Number,
      required: true
    },

    // Product title at the time of purchase
    title: {
      type: String
    },

    // Snapshot of the selected color (id + name + hex value). `value` identifies the color's stock.
    color: {
      id: {
        type: mongoose.Schema.Types.ObjectId,
        default: null
      },
      name: {
        type: String,
        default: null
      },
      value: {
        type: String,
        default: null
      }
    },

    size: {
      type: String
    },

    // Image of the SELECTED COLOR at the time of purchase
    image: {
      type: String
    },

    isPrepared: {
      type: Boolean,
      default: false
    },

    // Free gift coming from a promotion (price 0, linked to its promotion)
    isGift: { type: Boolean, default: false },
    promotionId: { type: mongoose.Schema.Types.ObjectId, ref: 'Promotion', default: null },
  }],

  deliveryInfo: {
    fullName: { type: String, required: true, trim: true },
    phone: { type: String, required: true, match: /^01[0125][0-9]{8}$/ },
    address: { type: String },
    pickupPoint: { type: mongoose.Schema.Types.ObjectId, ref: "PickupPoint" }
  },
  paymentMethod: { type: String, enum: ["cash", "card", "instapay", "wallet"], default: "cash" },
  paymentStatus: { type: String, enum: ["pending", "under_review", "paid", "failed"], default: "pending" },
  // Receipt image for manual InstaPay / wallet transfers (uploaded by the customer, confirmed by an admin)
  // publicId is private (select: false); it is only read by the admin receipt endpoint.
  paymentProof: { publicId: { type: String, default: null, select: false }, uploadedAt: { type: Date, default: null } },
  payoutDate: Date, paymentData: mongoose.Schema.Types.Mixed,
  subtotal: Number, discount: Number, shippingFee: Number, total: Number,
  // Flat discount for paying in advance (already included in `discount` and `total`)
  prepaidDiscount: { type: Number, default: 0 },
  coupon: { code: String, discountAmount: Number, originalTotal: Number, discountedTotal: Number },
  // Snapshot of the promotions that were re-verified and applied at checkout.
  // Kept on the order so historical transactions stay readable forever.
  promotions: {
    discount: { type: Number, default: 0 },
    freeShipping: { type: Boolean, default: false },
    applied: [{ promotionId: { type: mongoose.Schema.Types.ObjectId, ref: 'Promotion' }, name: String, kind: String, amount: Number }],
  },
  deliveryMethod: { type: String, enum: ["home", "pickup"], default: "home" },
  deliveryStatus: { type: String, enum: ["pending", "shipped", "delivered", "cancelled"], default: "pending" },

  // ─── WhatsApp order confirmation ──────────────────────────────────────────
  // Mirrors the customer-confirmation lifecycle. Only `confirmed` orders may be
  // shipped (see utils/confirmationStatus.js). deliveryStatus stays the
  // source of truth for the shipping side; this field adds who confirmed, when,
  // and over which channel.
  confirmationStatus: {
    type: String,
    enum: [
      "pending_confirmation",
      "confirmed",
      "cancelled_by_customer",
      "no_response",
      "shipped",
      "delivered",
      "returned",
      "refused",
    ],
    default: "pending_confirmation",
    index: true,
  },
  confirmation: {
    statusUpdatedAt: { type: Date, default: null },
    confirmedAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    noResponseAt: { type: Date, default: null },
    // whatsapp_button | admin_phone | system
    source: { type: String, trim: true, default: null },
    confirmedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    confirmedByName: { type: String, trim: true, default: null },
    confirmedByPhone: {
      userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      at: { type: Date, default: null },
    },
    // Manual WhatsApp path: when the owner pressed send, and how many times.
    sentAt: { type: Date, default: null },
    sentCount: { type: Number, default: 0 },
    lastMessage: { type: String, trim: true, default: null },
    reminder: {
      sentAt: { type: Date, default: null },
      count: { type: Number, default: 0 },
    },
    whatsapp: {
      waId: { type: String, trim: true, default: null },
      lastOutboundAt: { type: Date, default: null },
      lastInboundAt: { type: Date, default: null },
      lastStatus: { type: String, trim: true, default: null },
      lastStatusAt: { type: Date, default: null },
      lastError: { type: String, trim: true, default: null },
    },
    // Append-only audit trail, capped at 60 entries by the service.
    logs: [
      {
        _id: false,
        at: { type: Date, default: Date.now },
        action: { type: String, trim: true },
        actorType: { type: String, trim: true }, // customer | admin | system
        actorId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
        actorName: { type: String, trim: true, default: null },
        detail: { type: String, trim: true, default: "" },
        source: { type: String, trim: true, default: "system" },
      },
    ],
  },
  deliveredAt: Date, payoutProcessed: { type: Boolean, default: false },
  isPrepared: { type: Boolean, default: false },
  // Set once the stock of a cancelled order was returned to its color/size (prevents double restock)
  stockRestored: { type: Boolean, default: false },
  secretCode: { type: String, unique: true, required: true },
 // Courier tracking data, entered/updated by admin from the courier company's system
 shipment: {
 courier: { type: String, trim: true, default: null },
 waybillNumber: { type: String, trim: true, default: null },
 currentStation: { type: String, trim: true, default: null },
 currentStatus: { type: String, trim: true, default: null },
 courierAgent: { name: { type: String, trim: true, default: null }, phone: { type: String, trim: true, default: null } },
 branch: { name: { type: String, trim: true, default: null }, manager: { type: String, trim: true, default: null }, phone: { type: String, trim: true, default: null } },
 route: [{ _id: false, label: { type: String, trim: true }, station: { type: String, trim: true }, note: { type: String, trim: true } }],
 events: [{
 _id: false,
 status: { type: String, trim: true },
 title: { type: String, required: true, trim: true },
 description: { type: String, trim: true, default: '' },
 station: { type: String, trim: true, default: '' },
 occurredAt: { type: Date, default: Date.now },
 }],
 lastCheckedAt: { type: Date, default: null },
 },
}, { timestamps: true });

// ─── Performance Indexes ────────────────────────────────────────────────────
orderSchema.index({ buyer: 1, createdAt: -1 });
orderSchema.index({ "items.seller": 1, createdAt: -1 });
orderSchema.index({ "items.seller": 1, deliveryStatus: 1 });
orderSchema.index({ deliveryStatus: 1 });
orderSchema.index({ payoutProcessed: 1, deliveryStatus: 1 });
orderSchema.index({ "items.seller": 1, paymentStatus: 1, payoutProcessed: 1 });
orderSchema.index({ paymentStatus: 1 });
orderSchema.index({ isGuest: 1, createdAt: -1 });
orderSchema.index({ confirmationStatus: 1, createdAt: -1 });
orderSchema.index({ "deliveryInfo.phone": 1, createdAt: -1 });

// 🚀 Fast Order Number Generation (No Blocking Database Calls)
orderSchema.pre("save", function (next) {
  if (!this.isNew || this.orderNumber) return next();
  const dateStr = new Date().toISOString().slice(2, 10).replace(/-/g, ''); // YYMMDD
  const randomHex = crypto.randomBytes(2).toString('hex').toUpperCase(); // 4 chars
  const buyerTail = this.buyer.toString().slice(-3).toUpperCase();
  this.orderNumber = `${dateStr}-${buyerTail}-${randomHex}`;
  next();
});

export default mongoose.model("Order", orderSchema);
