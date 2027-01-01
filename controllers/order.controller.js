import Order from '../models/order.model.js';
import { prepaidDiscountPiasters } from '../utils/prepaid.js';
import Product from '../models/product.model.js';
import User from '../models/user.model.js';
import Cart from '../models/cart.model.js';
import Promotion from '../models/promotion.model.js';
import ShippingSettings from '../models/shippingSettings.model.js';
import mongoose from 'mongoose';
import createError from '../utils/error.js';
import { createNotifications } from '../utils/notification.js';
import { sendPushToAdmins, ADMIN_ROLES } from '../utils/webPush.js';
import { formatPaginationResponse } from '../middlewares/pagination.js';
import { withStableTiebreaker } from '../utils/pagination.js';
import { earnPointsFromOrder, revokePointsFromOrder, refundRedeemedPointsForOrder } from './loyalty.controller.js';
import LoyaltyTransaction from '../models/loyaltyTransaction.model.js';
import { computeRedemption } from '../utils/loyaltyMath.js';
import { resolveSelection, reserveStock, returnStock, restoreOrderStock } from '../utils/inventory.js';
import { priceOrder } from '../services/promotion.service.js';
import { canShip, confirmationFromDelivery, CONFIRMATION_STATUS, CONFIRMATION_STATUS_VALUES } from '../utils/confirmationStatus.js';

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);
// ─── Order confirmation (manual path only: no WhatsApp API on this branch) ────
const logConfirmation = async (orderId, entry) => {
  try {
    await Order.updateOne(
      { _id: orderId },
      {
        $push: {
          "confirmation.logs": {
            $each: [{
              at: new Date(),
              action: entry.action || "note",
              actorType: entry.actorType || "system",
              actorId: entry.actorId || null,
              actorName: entry.actorName || null,
              detail: String(entry.detail || "").slice(0, 400),
              source: entry.source || "admin",
            }],
            $slice: -60,
          },
        },
        $set: { "confirmation.statusUpdatedAt": new Date() },
      }
    );
  } catch (err) {
    console.error("[confirmation] log write failed:", err?.message);
  }
};

const getEffectivePrice = (product) => {
  return product.discountedPrice ?? product.price;
};
const generateUniqueSecretCode = async (buyerId, retries = 3) => {
  if (retries === 0) throw new Error("فشل في توليد كود سري فريد");
  const timestamp = Date.now().toString().slice(-6);
  const randomDigits = Math.floor(100 + Math.random() * 900);
  const buyerSuffix = buyerId.toString().slice(-3);
  const code = `${timestamp}${randomDigits}${buyerSuffix}`;

  const existingOrder = await Order.findOne({ secretCode: code }).lean();
  if (existingOrder) return generateUniqueSecretCode(buyerId, retries - 1);
  return code;
};

export const createOrderFilterObj = (req, res, next) => {
  let filterObj = {};
  const { buyer, seller, product, minTotal, maxTotal, paymentMethod, paymentStatus, deliveryMethod, deliveryStatus, payoutProcessed, isPrepared, secretCode, startDate, endDate, search } = req.query;

  if (buyer) filterObj.buyer = new mongoose.Types.ObjectId(buyer);
  if (seller) filterObj['items.seller'] = new mongoose.Types.ObjectId(seller);
  if (product) filterObj['items.product'] = new mongoose.Types.ObjectId(product);

  if (minTotal || maxTotal) {
    filterObj.total = {};
    if (minTotal) filterObj.total.$gte = parseFloat(minTotal);
    if (maxTotal) filterObj.total.$lte = parseFloat(maxTotal);
  }

  if (paymentMethod) filterObj.paymentMethod = paymentMethod;
  if (paymentStatus) filterObj.paymentStatus = paymentStatus;
  if (deliveryMethod) filterObj.deliveryMethod = deliveryMethod;
  if (deliveryStatus) filterObj.deliveryStatus = deliveryStatus;
  if (payoutProcessed !== undefined) filterObj.payoutProcessed = payoutProcessed === 'true';
  if (isPrepared !== undefined) filterObj.isPrepared = isPrepared === 'true';
  if (secretCode) filterObj.secretCode = secretCode;

  if (startDate || endDate) {
    filterObj.createdAt = {};
    if (startDate) filterObj.createdAt.$gte = new Date(startDate);
    if (endDate) filterObj.createdAt.$lte = new Date(endDate);
  }

  if (search) {
    filterObj.$or = [
      { 'deliveryInfo.fullName': { $regex: search, $options: 'i' } },
      { 'deliveryInfo.phoneNumber': { $regex: search, $options: 'i' } },
      { 'deliveryInfo.address': { $regex: search, $options: 'i' } },
      { secretCode: { $regex: search, $options: 'i' } }
    ];
  }

  req.filterObj = filterObj;
  next();
};

export const createOrder = async (req, res, next) => {
  try {
    const { deliveryMethod, paymentMethod, deliveryInfo, items: buyNowItems } = req.body;

    if (!deliveryInfo?.fullName || !deliveryInfo?.phone) {
      throw new createError("بيانات التوصيل (الاسم والرقم) مطلوبة", 400);
    }

    // orderItemsSource: مصفوفة موحّدة { product, quantity, colors, sizes, image }
    // تُبنى إما من عناصر "اشترِ الآن" المرسلة مباشرة، أو من سلة اليوزر كالمعتاد.
    let orderItemsSource;
    let appliedCoupon = null;
    let cart = null; // يبقى null في وضع "اشترِ الآن" — مفيش سلة نحذفها

    if (Array.isArray(buyNowItems) && buyNowItems.length > 0) {
      // ─── وضع الشراء المباشر: من غير أي لمس لسلة اليوزر المحفوظة ───
      const ids = buyNowItems.map((it) => it.productId);
      if (ids.some((id) => !isValidObjectId(id))) {
        throw new createError("معرف منتج غير صالح", 400);
      }

      const products = await Product.find({ _id: { $in: ids } })
        .select("price discountedPrice seller quantity title colors status isApproved category");
      const productsById = new Map(products.map((p) => [p._id.toString(), p]));

      orderItemsSource = buyNowItems.map((it) => {
        const product = productsById.get(it.productId);
        if (!product || product.status !== "available") {
          throw new createError("أحد المنتجات لم يعد متوفراً", 400);
        }
        const quantity = Math.max(1, parseInt(it.quantity) || 1);
        return {
          product,
          quantity,
          colors: it.color ? [it.color] : [],
          sizes: it.size ? [it.size] : [],
        };
      });
      // لا يوجد كوبون مطبّق في الشراء المباشر (مفيش سلة أصلاً)
    } else {
      // ─── الوضع الحالي بدون أي تغيير: من سلة اليوزر ───
      cart = await Cart.findOne({ user: req.user._id })
        .populate({
          path: "items.product",
          select: "price discountedPrice seller quantity title colors status isApproved category",
        });

      if (!cart || cart.items.length === 0) {
        throw new createError("السلة فارغة", 404);
      }

      orderItemsSource = cart.items.map((item) => ({
        product: item.product,
        quantity: item.quantity,
        colors: item.colors,
        sizes: item.sizes,
      }));
      appliedCoupon = cart.appliedCoupon || null;
    }

    // ── v5: stock is tracked per Product + Color + Size ─────────────────────
    // 1) Validate every selection against the product's own colors/sizes (clear errors).
    // 2) The same variant may appear on several lines, so check the SUM per variant.
    const variantTotals = new Map();
    for (const item of orderItemsSource) {
      if (!item.product || item.product.status !== "available") {
        throw new createError("أحد المنتجات لم يعد متوفراً", 400);
      }
      const colorValue = item.colors?.[0];
      const size = item.sizes?.[0];
      const k = `${item.product._id}|${String(colorValue).toLowerCase()}|${String(size).toUpperCase()}`;
      const total = (variantTotals.get(k) || 0) + item.quantity;
      variantTotals.set(k, total);
      const { color, sizeEntry } = resolveSelection(item.product, colorValue, size, total);
      // The snapshot (name/image) always comes from the product itself, never from the client
      item.colorDoc = color;
      item.sizeValue = sizeEntry.size;
    }

    // 3) Take the stock atomically (all-or-nothing). Two buyers can never get the last piece.
    const stockLines = orderItemsSource.map((item) => ({
      productId: item.product._id,
      colorValue: item.colorDoc.value,
      size: item.sizeValue,
      quantity: item.quantity,
    }));
    await reserveStock(stockLines);

    // From here on, if anything fails before the order exists, the reserved stock is given back.
    let order;
    let pricing;
    let pointsTaken = 0;
    let pointsDiscount = 0;
    try {

    // ── Server-side pricing (single source of truth) ──────────────────────
    // Promotions are re-verified here against the DB, never trusted from the
    // client. Shipping comes from the existing ShippingSettings (+ live
    // free-shipping promotion). All math runs in integer piasters.
    pricing = await priceOrder({
      items: orderItemsSource,
      deliveryMethod: deliveryMethod || "home",
      address: deliveryInfo?.address || "",
      couponDiscount: appliedCoupon?.discountAmount || 0,
      couponCode: appliedCoupon?.code || null,
    });

    const subtotal = pricing.subtotal;
    let discount = pricing.promotionDiscount + pricing.couponDiscount;
    const shippingFee = pricing.shippingFee;
    let total = pricing.total;

    // ── Loyalty points redemption (server-side, validated against the DB) ──
    // Cap base = merchandise after promotions and coupon, before shipping.
    // Points are taken atomically (balance can never go negative) and given
    // back below if the order cannot be created.
    const requestedPoints = req.body?.redeemPoints;
    if (requestedPoints !== undefined && requestedPoints !== null && Number(requestedPoints) !== 0) {
      const buyer = await User.findById(req.user._id).select('loyalty').lean();
      const basePiasters = Math.max(0, Math.round(subtotal * 100) - Math.round(pricing.promotionDiscount * 100) - Math.round(pricing.couponDiscount * 100));
      let red;
      try {
        red = computeRedemption({ requestedPoints, balance: buyer?.loyalty?.points, basePiasters });
      } catch (e) {
        throw new createError(e.message, 400);
      }
      const taken = await User.findOneAndUpdate(
        { _id: req.user._id, 'loyalty.points': { $gte: red.points } },
        { $inc: { 'loyalty.points': -red.points, 'loyalty.totalRedeemed': red.points } },
        { new: true, select: 'loyalty' }
      ).lean();
      if (!taken) throw new createError('رصيد النقاط غير كافٍ', 400);
      pointsTaken = red.points;
      pointsDiscount = red.discountPiasters / 100;
      discount = Math.round((discount + pointsDiscount) * 100) / 100;
      total = Math.round(Math.max(0, total * 100 - red.discountPiasters)) / 100;
    }

    // ── Prepaid discount (InstaPay / wallet transfer): flat amount off the merchandise ──
    const prepaidDiscount = prepaidDiscountPiasters(
      paymentMethod,
      Math.round(total * 100) - Math.round(shippingFee * 100)
    ) / 100;
    if (prepaidDiscount > 0) {
      discount = Math.round((discount + prepaidDiscount) * 100) / 100;
      total = Math.round(total * 100 - prepaidDiscount * 100) / 100;
    }

    // ── Gift lines from live promotions (price 0, stock reserved like any item) ──
    const giftOrderItems = [];
    const giftStockLines = [];
    for (const gift of pricing.giftLines || []) {
      try {
        if (!isValidObjectId(gift.productId)) continue;
        const giftProduct = await Product.findById(gift.productId)
          .select("title seller price colors status isApproved")
          .lean();
        if (!giftProduct || giftProduct.status !== "available") continue;

        const colorEntry = (giftProduct.colors || []).find(
          (c) => c.available !== false && (c.sizes || []).some((s2) => s2.quantity >= gift.quantity)
        );
        if (!colorEntry) continue; // gift out of stock → promotion is skipped, never a phantom gift
        const sizeEntry = colorEntry.sizes.find((s2) => s2.quantity >= gift.quantity);

        giftStockLines.push({
          productId: giftProduct._id,
          colorValue: colorEntry.value,
          size: sizeEntry.size,
          quantity: gift.quantity,
        });
        giftOrderItems.push({
          product: giftProduct._id,
          seller: giftProduct.seller,
          title: giftProduct.title,
          quantity: gift.quantity,
          price: 0,
          color: { id: colorEntry._id || null, name: colorEntry.name, value: colorEntry.value },
          size: sizeEntry.size,
          image: colorEntry.image,
          isGift: true,
          promotionId: gift.promotionId,
        });
      } catch (giftError) {
        console.error('[promotion] gift resolution failed:', giftError.message);
      }
    }

    if (giftStockLines.length) {
      try {
        await reserveStock(giftStockLines);
      } catch (giftStockError) {
        console.error('[promotion] gift stock reservation failed:', giftStockError.message);
        giftStockLines.length = 0;
        giftOrderItems.length = 0;
      }
    }

    const secretCode = await generateUniqueSecretCode(req.user._id);

    [order] = await Order.create([{
      buyer: req.user._id,
      items: orderItemsSource.map((item) => ({
        product: item.product._id,
        seller: item.product.seller,
        title: item.product.title,
        quantity: item.quantity,
        price: getEffectivePrice(item.product),
        color: {
          id: item.colorDoc._id || null,
          name: item.colorDoc.name,
          value: item.colorDoc.value,
        },
        size: item.sizeValue,
        image: item.colorDoc.image,
      })).concat(giftOrderItems),
      paymentMethod: paymentMethod || "cash",
      paymentStatus: "pending",
      deliveryStatus: "pending",
      deliveryMethod: deliveryMethod || "home",
      deliveryInfo: {
        fullName: deliveryInfo.fullName.trim(),
        phone: deliveryInfo.phone.trim(),
        address: deliveryMethod === "home" ? deliveryInfo.address : undefined,
        pickupPoint: deliveryMethod === "pickup" ? deliveryInfo.pickupPoint : undefined,
      },
      subtotal, discount, shippingFee, total, prepaidDiscount,
      coupon: appliedCoupon,
      promotions: {
        discount: pricing.promotionDiscount,
        freeShipping: Boolean(pricing.freeShippingFromPromotion || (shippingFee === 0 && deliveryMethod !== "pickup")),
        applied: (pricing.discounts || []).map((d) => ({
          promotionId: d.promotionId, name: d.name, kind: d.kind, amount: d.amount,
        })),
      },
      secretCode,
    }]);
    } catch (orderErr) {
      // The order was not created: give any redeemed points back.
      if (pointsTaken > 0) {
        try {
          await User.findByIdAndUpdate(req.user._id, { $inc: { 'loyalty.points': pointsTaken, 'loyalty.totalRedeemed': -pointsTaken } });
        } catch (e) { console.error('[CRITICAL] Points refund failed:', req.user._id, pointsTaken, e); }
      }
      // The order was not created: put the reserved stock back so it is not lost.
      for (const line of stockLines) {
        try { await returnStock(line); } catch (e) { console.error('[CRITICAL] Stock return failed:', line, e); }
      }
      for (const line of giftStockLines) {
        try { await returnStock(line); } catch (e) { console.error('[CRITICAL] Gift stock return failed:', line, e); }
      }
      throw orderErr;
    }

    if (pointsTaken > 0) {
      try {
        const u = await User.findById(req.user._id).select('loyalty').lean();
        await LoyaltyTransaction.create({
          user: req.user._id, type: 'redeemed', points: -pointsTaken, source: 'redemption',
          referenceId: order._id, referenceModel: 'Order',
          description: `Points redeemed at checkout (-${pointsDiscount} EGP) on order #${order._id}`,
          balanceAfter: u?.loyalty?.points ?? 0,
        });
      } catch (e) { console.error('[Loyalty] redemption ledger write failed:', order._id, e.message); }
    }

    // نحذف السلة فقط لو الطلب اتعمل من السلة فعلاً (مش من "اشترِ الآن")
    if (cart) {
      await Cart.findByIdAndDelete(cart._id);
    }

    // Redemption counters: atomic $inc, guarded by the same limit condition,
    // so two simultaneous checkouts can never exceed a promotion's usage limit.
    for (const d of pricing.discounts || []) {
      try {
        await Promotion.updateOne(
          { _id: d.promotionId, $or: [{ usageLimit: null }, { $expr: { $lt: ['$usageCount', '$usageLimit'] } }] },
          { $inc: { usageCount: 1 } }
        );
      } catch (e) { console.error('[promotion] usage increment failed:', e.message); }
    }

    (async () => {
      try {
        const io = req.app.get("io");
        const sellerIds = [...new Set(orderItemsSource.map((i) => i.product.seller.toString()))];
        // Every admin and super_admin gets the alert (skip any who is already notified as the seller)
        const adminUsersForOrder = (await User.find({ role: { $in: ADMIN_ROLES } }).select("_id").lean())
          .map((a) => a._id.toString())
          .filter((id) => !sellerIds.includes(id));

        await Promise.all([
          ...sellerIds.map((sellerId) =>
            createNotifications({
              io, title: "🔔 طلب جديد",
              message: `لديك طلب جديد. رقم الطلب: \u2066${order.orderNumber}\u2069`,
              type: "ORDER_PLACED", actor: req.user._id, userId: sellerId,
              data: { orderId: order._id }, link: `/orders/${order._id}`,
            })
          ),
          createNotifications({
            io, title: "✅ تم استلام طلبك",
            message: `تم استلام طلبك رقم #\u2066${order.orderNumber}\u2069 بنجاح وسيتم تجهيزه`,
            type: "ORDER_PLACED", actor: req.user._id,
            userId: req.user._id.toString(),
            data: { orderId: order._id }, link: `/orders/${order._id}`,
          }),
          ...(adminUsersForOrder.length ? [createNotifications({
            io, title: "🔔 طلب جديد",
            message: `طلب جديد. رقم الطلب: \u2066${order.orderNumber}\u2069`,
            type: "ORDER_PLACED", actor: req.user._id,
            userId: adminUsersForOrder,
            data: { orderId: order._id }, link: `/orders/${order._id}`,
          })] : []),
        ]);

        // Web Push to admin devices (does not block the response)
        sendPushToAdmins({
          title: "🔔 طلب جديد",
          body: `طلب جديد. رقم الطلب: \u2066${order.orderNumber}\u2069`,
          url: "/admin",
          tag: `order-${order._id.toString()}`,
        }).catch((err) => console.error("[webPush] admin push failed:", err?.message));
      } catch (err) {
        if (process.env.NODE_ENV !== "production") console.error("Notification Error:", err);
      }
    })();

    res.status(201).json({ status: "success", message: "تم إنشاء الطلب بنجاح", data: order });
  } catch (error) {
    next(error);
  }
};
export const orderComplete = async (req, res, next) => {
  try {
    const { id, code } = req.body;

    // 1. تحديث الطلب وتأكيد الاستلام
    const order = await Order.findOneAndUpdate(
      { _id: id, secretCode: code, payoutProcessed: false },
      {
        $set: {
          deliveryStatus: 'delivered',
          paymentStatus: 'paid',
          deliveredAt: new Date(),
          payoutProcessed: true // تأشير الطلب كمحسوب لمنع التكرار
        }
      },
      { new: true }
    ).populate('items.seller');

    if (!order) throw new createError("الطلب غير موجود أو تم تحصيله مسبقاً", 400);

    // 2. حساب الأرباح وتوزيعها على البائعين (مع مهلة2 أيام)
    const releaseDate = new Date();
    releaseDate.setDate(releaseDate.getDate() + 1);

    // Aggregate earnings per seller
    const sellerEarningsMap = {};
    for (const item of order.items) {
      const sid = item.seller._id.toString();
      sellerEarningsMap[sid] = (sellerEarningsMap[sid] || 0) + item.price * item.quantity;
    }

    // Parallel wallet updates using Promise.all
    await Promise.all(
      Object.entries(sellerEarningsMap).map(([sellerId, amount]) =>
        User.findByIdAndUpdate(sellerId, {
          $inc: { 'wallet.pendingBalance': amount },
          $push: {
            'wallet.pendingTransactions': {
              orderId: order._id,
              amount,
              releaseDate,
              status: 'pending',
            },
          },
        })
      )
    );

    // 3. منح نقاط الولاء للمشتري عند التسليم بالكود السري
    if (order.buyer) {
      (async () => {
        try {
          await earnPointsFromOrder(order.buyer.toString(), order._id.toString(), Math.max(0, (Number(order.total) || 0) - (Number(order.shippingFee) || 0)));
        } catch (err) {
          console.error('[Loyalty] orderComplete — failed to award points:', err);
        }
      })();
    }

    // 4. الإشعارات (fire-and-forget)
    (async () => {
      try {
        const io = req.app.get("io");
        const sellerIds = Object.keys(sellerEarningsMap);
        await Promise.all([
          createNotifications({
            io, title: '📦 تم تسليم الطلب',
            message: 'تم تسليم طلبك بنجاح!',
            type: 'ORDER_COMPLETED', actor: req.user._id,
            userId: order.buyer.toString(),
            data: { orderId: order._id }, link: `/orders/${order._id}`,
          }),
          ...sellerIds.map((sellerId) =>
            createNotifications({
              io, title: '💵 أرباح معلقة',
              message: `تم استلام الطلب #\u2066${order.orderNumber}\u2069. رصيدك سيصبح متاحاً قريباً.`,
              type: 'ORDER_DELIVERED', actor: req.user._id,
              userId: sellerId,
              data: { orderId: order._id }, link: '/vendor/dashboard',
            })
          ),
        ]);
      } catch (err) {
        if (process.env.NODE_ENV !== 'production') console.error("Notification Error:", err);
      }
    })();

    res.status(200).json({ message: 'تم استكمال الطلب وإضافة الأرباح للمعالجة' });
  } catch (err) {
    next(err); // استخدام next بدلاً من console.error فقط لتمرير الخطأ للمستخدم
  }
};

export const updatePayment = async (req, res, next) => {
  try {
    if (req.user.role !== 'admin' && req.user.role !== 'super_admin') throw new createError("صلاحيات غير كافية", 403);

    const { orderId, paymentStatus } = req.body;
    if (!isValidObjectId(orderId)) throw new createError("ID غير صالح", 400);
    if (!['pending', 'under_review', 'paid', 'failed'].includes(paymentStatus)) throw new createError("حالة دفع غير صالحة", 400);

    const order = await Order.findById(orderId);
    if (!order) throw new createError("الطلب غير موجود", 404);

    const previousStatus = order.paymentStatus;
    order.paymentStatus = paymentStatus;
    await order.save();

    if (previousStatus !== 'paid' && paymentStatus === 'paid') {
      (async () => {
        try {
          const io = req.app.get("io");
          const sellerIds = [...new Set(order.items.map(item => item.seller.toString()))];
          await createNotifications({
            io, title: "💰 تم الدفع",
            message: `تم تأكيد دفع الطلب رقم \u2066${order.orderNumber}\u2069`,
            type: "ORDER_PAID", actor: req.user._id, userId: sellerIds,
            data: { orderId: order._id }, link: `/seller/orders/${order._id}`,
          });
        } catch (err) { console.error(err); }
      })();
    }

    res.status(200).json({ message: 'تم تحديث حالة الدفع', order });
  } catch (error) { next(error); }
};

export const updateDeliveryStatus = async (req, res, next) => {
  try {
    if (req.user.role !== 'admin' && req.user.role !== 'super_admin') throw new createError("صلاحيات غير كافية", 403);
    const { id, deliveryStatus } = req.body;
    const order = await Order.findById(id);

    if (!order) throw new createError("الطلب غير موجود", 404);

    const oldStatus = order.deliveryStatus;
    const oldConfirmation = order.confirmationStatus || CONFIRMATION_STATUS.PENDING;

    // Only a confirmed order may be handed to the courier. This is the API-side
    // half of the rule; the admin panel hides the option as well.
    if (deliveryStatus === 'shipped' && !canShip(oldConfirmation)) {
      throw new createError(
        "الطلب لسه متأكدش من العميل. أكّده الأول (واتساب أو بالهاتف) قبل الشحن.",
        409
      );
    }

    order.deliveryStatus = deliveryStatus;
    const nextConfirmation = confirmationFromDelivery({ deliveryStatus, current: oldConfirmation });
    if (nextConfirmation !== oldConfirmation) {
      order.confirmationStatus = nextConfirmation;
      order.set('confirmation.statusUpdatedAt', new Date());
    }

    // Return the stock to the exact color + size when an order is cancelled before delivery.
    // (A delivered order that comes back is a return: the goods must be inspected first, so no automatic restock.)
    if (deliveryStatus === 'cancelled' && oldStatus !== 'cancelled' && oldStatus !== 'delivered' && !order.stockRestored) {
      const report = await restoreOrderStock(order);
      order.stockRestored = true;
      if (report.skipped.length) console.warn(`[Stock] Order ${order._id}: ${report.skipped.length} item(s) could not be restocked (old order format / color or size removed)`, report.skipped);
    }
    await order.save();

    // Award loyalty points when order is delivered
    if (oldStatus !== 'delivered' && deliveryStatus === 'delivered' && order.buyer) {
      (async () => {
        try {
          await earnPointsFromOrder(order.buyer.toString(), order._id.toString(), Math.max(0, (Number(order.total) || 0) - (Number(order.shippingFee) || 0)));
        } catch (err) {
          console.error('Error awarding loyalty points:', err);
        }
      })();
    }

    // Give redeemed points back when an order is cancelled before delivery
    if (deliveryStatus === 'cancelled' && oldStatus !== 'cancelled' && oldStatus !== 'delivered' && order.buyer) {
      refundRedeemedPointsForOrder(order.buyer.toString(), order._id.toString());
    }

    // Take the points back when a delivered order is cancelled/returned
    if (oldStatus === 'delivered' && deliveryStatus !== 'delivered' && order.buyer) {
      (async () => {
        try {
          await revokePointsFromOrder(order.buyer.toString(), order._id.toString(), `order_${deliveryStatus}`);
        } catch (err) {
          console.error('Error revoking loyalty points:', err);
        }
      })();
    }

    (async () => {
      try {
        const io = req.app.get("io");
        await createNotifications({
          io, title: "تحديث حالة الطلب ✅",
          message: `📦 تم تغيير حالة طلبك إلى: ${deliveryStatus}`,
          type: "ORDER_PACKED", actor: req.user._id, userId: order.buyer.toString(),
          data: { orderId: order._id }, link: `/orders/${order._id}`,
        });
      } catch (err) { console.error(err); }
    })();

    if (nextConfirmation !== oldConfirmation) {
      logConfirmation(order._id, {
        action: `delivery_${deliveryStatus}`,
        actorType: "admin",
        actorId: req.user._id,
        detail: `حالة التأكيد اتغيرت إلى ${nextConfirmation} مع حالة التوصيل ${deliveryStatus}`,
        source: "admin",
      });
    }

    res.json({ message: 'تم التحديث' });
  } catch (err) { next(err); }
};

/**
 * POST /api/orders/:id/message-log (admin)
 * The owner sent a WhatsApp message by hand (wa.me). This records it, so the
 * panel can show who has been messaged and who has not — nothing is sent here.
 *   kind: "confirmation" | "status"
 *   status: shipped | out_for_delivery | delivered | delayed (kind=status only)
 */
const STATUS_MESSAGE_LABELS = {
  shipped: "تم الشحن",
  out_for_delivery: "مع المندوب",
  delivered: "تم التوصيل",
  delayed: "تأخير",
};

export const logOrderMessage = async (req, res, next) => {
  try {
    if (req.user.role !== 'admin' && req.user.role !== 'super_admin') {
      throw new createError('صلاحيات غير كافية', 403);
    }
    const { id } = req.params;
    if (!isValidObjectId(id)) throw new createError('معرف الطلب غير صالح', 400);

    const kind = String(req.body?.kind || '').trim();
    const statusKey = String(req.body?.status || '').trim();
    if (!['confirmation', 'status'].includes(kind)) throw new createError('نوع الرسالة غير صحيح', 400);
    if (kind === 'status' && !STATUS_MESSAGE_LABELS[statusKey]) throw new createError('حالة غير معروفة', 400);

    const order = await Order.findById(id).select('orderNumber confirmationStatus').lean();
    if (!order) throw new createError('الطلب غير موجود', 404);

    const now = new Date();
    const isConfirmation = kind === 'confirmation';

    if (isConfirmation) {
      await Order.updateOne(
        { _id: id },
        {
          $set: {
            'confirmation.sentAt': now,
            'confirmation.lastMessage': 'confirmation',
            'confirmation.statusUpdatedAt': now,
            // A sent message is still waiting on the customer: never overwrite a decision.
            ...(order.confirmationStatus && order.confirmationStatus !== 'pending_confirmation'
              ? {}
              : { confirmationStatus: CONFIRMATION_STATUS.PENDING }),
          },
          $inc: { 'confirmation.sentCount': 1 },
        }
      );
    } else {
      await Order.updateOne(
        { _id: id },
        {
          $set: {
            'confirmation.lastMessage': `status:${statusKey}`,
            'confirmation.statusUpdatedAt': now,
          },
          $inc: { 'confirmation.sentCount': 1 },
        }
      );
    }

    await logConfirmation(id, {
      action: isConfirmation ? 'confirmation_sent' : `status_message_sent:${statusKey}`,
      actorType: 'admin',
      actorId: req.user._id,
      actorName: `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() || req.user.email || 'admin',
      detail: isConfirmation
        ? 'اتبعتت رسالة تأكيد الأوردر على واتساب (يدوي)'
        : `اتبعتت رسالة تحديث الحالة: ${STATUS_MESSAGE_LABELS[statusKey]} (يدوي)`,
    });

    res.json({
      success: true,
      kind,
      status: isConfirmation ? 'pending_confirmation' : statusKey,
      sentAt: now,
      message: isConfirmation ? 'تم تسجيل إرسال التأكيد' : 'تم تسجيل رسالة الحالة',
    });
  } catch (err) { next(err); }
};

/**
 * PATCH /api/orders/:id/confirm-phone (admin)
 * «تأكيد بالهاتف»: the admin called the customer and confirmed the order by
 * voice. Records who confirmed and when; only a confirmed order can ship.
 */
export const confirmByPhoneAdmin = async (req, res, next) => {
  try {
    if (req.user.role !== 'admin' && req.user.role !== 'super_admin') {
      throw new createError('صلاحيات غير كافية', 403);
    }
    const { id } = req.params;
    if (!isValidObjectId(id)) throw new createError('معرف الطلب غير صالح', 400);

    const order = await Order.findById(id);
    if (!order) throw new createError('الطلب غير موجود', 404);

    const current = order.confirmationStatus || CONFIRMATION_STATUS.PENDING;
    if ([CONFIRMATION_STATUS.SHIPPED, CONFIRMATION_STATUS.DELIVERED, CONFIRMATION_STATUS.RETURNED].includes(current)) {
      throw new createError('الطلب اتشحن خلاص، مينفعش يتأكد بالهاتف من هنا', 409);
    }

    const now = new Date();
    const adminName = `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() || req.user.email || 'admin';

    await Order.updateOne(
      { _id: id },
      {
        $set: {
          confirmationStatus: CONFIRMATION_STATUS.CONFIRMED,
          'confirmation.statusUpdatedAt': now,
          'confirmation.confirmedAt': now,
          'confirmation.source': 'admin_phone',
          'confirmation.confirmedBy': req.user._id,
          'confirmation.confirmedByName': adminName,
          'confirmation.confirmedByPhone.at': now,
          'confirmation.confirmedByPhone.userId': req.user._id,
        },
      }
    );

    await logConfirmation(id, {
      action: 'admin_confirmed_by_phone',
      actorType: 'admin',
      actorId: req.user._id,
      actorName: adminName,
      detail: 'تم التأكيد بالهاتف من لوحة التحكم',
    });

    res.json({
      success: true,
      message: `تم تأكيد الطلب بواسطة ${adminName}`,
      confirmationStatus: CONFIRMATION_STATUS.CONFIRMED,
      confirmedByName: adminName,
      confirmedAt: now,
    });
  } catch (err) { next(err); }
};

export const confirmItemPreparation = async (req, res, next) => {
  try {
    const sellerId = req.user._id.toString();
    const { orderId, itemId } = req.params;

    const order = await Order.findOne({ _id: orderId, "items.seller": req.user._id });
    if (!order) throw new createError("الطلب غير موجود", 404);

    const item = order.items.find((it) => it._id.toString() === itemId && (it.seller?._id || it.seller).toString() === sellerId);
    if (!item) throw new createError("المنتج غير موجود أو لا تملك صلاحية عليه", 403);
    if (item.isPrepared) throw new createError("المنتج مجهز مسبقاً", 400);

    item.isPrepared = true;
    order.isPrepared = order.items.every((it) => it.isPrepared);
    await order.save();

    res.json({ message: "success", item: { _id: item._id, isPrepared: item.isPrepared }, orderPrepared: order.isPrepared });
  } catch (err) { next(err); }
};

export const confirmPreparation = async (req, res, next) => {
  try {
    const sellerId = req.user._id.toString();
    const order = await Order.findOne({ _id: req.params.id, "items.seller": req.user._id });

    if (!order) throw new createError("الطلب غير موجود", 404);

    const sellerItems = order.items.filter((it) => (it.seller?._id || it.seller).toString() === sellerId);
    let anyUpdated = false;

    sellerItems.forEach((it) => {
      if (!it.isPrepared) { it.isPrepared = true; anyUpdated = true; }
    });

    order.isPrepared = order.items.every((it) => it.isPrepared);
    await order.save();

    // 🔔 NOTIFICATION: Order Prepared
    if (anyUpdated) {
      (async () => {
        try {
          const io = req.app.get("io");
          const adminUsers = await User.find({ role: { $in: ADMIN_ROLES } }).select('_id').lean();
          if (adminUsers.length > 0) {
            const productNames = sellerItems.map(it => it.product?.title || "Product");
            await createNotifications({
              io,
              title: "📦 تم تجهيز الطلب",
              message: `قام البائع بتجهيز ${productNames.length} منتج${productNames.length > 1 ? "ات" : ""} (${productNames[0]})`,
              type: "ORDER_PREPARED",
              actor: req.user._id,
              userId: adminUsers.map(a => a._id.toString()),
              data: { orderId: order._id, orderNumber: order.orderNumber, products: productNames, itemsCount: productNames.length },
              link: `/admin/orders/${order._id}`,
            });
          }
        } catch (err) {
          if (process.env.NODE_ENV !== 'production') console.error("Notification error:", err);
        }
      });
    }

    res.json({ message: anyUpdated ? 'success' : 'fail', orderPrepared: order.isPrepared, updatedItems: sellerItems.map(it => ({ _id: it._id, isPrepared: it.isPrepared })) });
  } catch (err) { next(err); }
};

export const getAdminOrders = async (req, res, next) => {
  try {
    const { page, limit, skip } = req.pagination;
    const sortObj = withStableTiebreaker(req.sort);
    const filterObj = req.filter || {};
    const searchFilter = req.searchFilter || {};

    const filter = { ...filterObj, ...searchFilter };

    // Confirmation filter: one status, or "awaiting" for the two states that
    // still need a customer answer.
    const wanted = String(req.query.confirmationStatus || "").trim();
    if (wanted === "awaiting") {
      filter.confirmationStatus = { $in: [CONFIRMATION_STATUS.PENDING, CONFIRMATION_STATUS.NO_RESPONSE] };
    } else if (CONFIRMATION_STATUS_VALUES.includes(wanted)) {
      filter.confirmationStatus = wanted;
    }

    const total = await Order.countDocuments(filter);
    const orders = await Order.find(filter)
      .populate('buyer', 'firstName lastName email phone')
      .populate({ path: 'items.product', select: 'title titleEn' })
      .populate({ path: 'items.seller', select: 'firstName lastName email phone wallet' })
      .sort(sortObj).skip(skip).limit(limit).lean();
    console.log(orders, 'orders25')
    res.json(formatPaginationResponse(orders, total, req.pagination));
  } catch (err) { next(err); }
};

export const getUserOrders = async (req, res, next) => {
  try {
    const { page, limit, skip } = req.pagination;

    const sortObj = withStableTiebreaker(req.sort);
    const filterObj = req.filter || {};
    const searchFilter = req.searchFilter || {};

    const filter = {
      buyer: req.user._id,
      ...filterObj,
      ...searchFilter
    };

    const total = await Order.countDocuments(filter);

    const orders = await Order.find(filter)
      .populate({
        path: 'items.product',
        select: 'title titleEn name price discountedPrice'
      })
      .sort(sortObj)
      .skip(skip)
      .limit(limit)
      .lean();

    res.json(
      formatPaginationResponse(
        orders,
        total,
        req.pagination
      )
    );
  } catch (err) {
    next(err);
  }
};
export const getSellerOrders = async (req, res, next) => {
  try {
    const { page, limit, skip } = req.pagination;
    const sortObj = withStableTiebreaker(req.sort);
    const filterObj = req.filter || {};
    const searchFilter = req.searchFilter || {};

    const filter = { "items.seller": req.user._id, ...filterObj, ...searchFilter };

    const total = await Order.countDocuments(filter);
    const orders = await Order.find(filter)
      .select('-secretCode -discount -payoutProcessed -deliveryInfo')
      .populate('items.product', 'title titleEn')
      .sort(sortObj)
      .skip(skip)
      .limit(limit)
      .lean();

    const filteredOrders = orders.map(order => {
      const sellerItems = order.items.filter(item => item.seller?._id?.toString() === req.user._id.toString());
      const sellerSubtotal = sellerItems.reduce((acc, item) => acc + item.price * item.quantity, 0);
      return { ...order, items: sellerItems, sellerSubtotal };
    });

    res.json(formatPaginationResponse(filteredOrders, total, req.pagination));
  } catch (error) { next(error); }
};

export const getVendorEarnings = async (req, res, next) => {
  try {
    const orders = await Order.find({ "items.seller": req.params.vendorId, payoutProcessed: true }).lean();
    let earnings = 0;
    orders.forEach(order => {
      order.items.forEach(item => {
        if (item.seller.toString() === req.params.vendorId) {
          const itemTotal = item.price * item.quantity;
          const fee = itemTotal < 300 ? 0.12 : itemTotal <= 799 ? 0.10 : itemTotal <= 1999 ? 0.08 : 0.06;
          earnings += itemTotal * (1 - fee);
        }
      });
    });
    res.json({ earnings });
  } catch (err) { next(err); }
};

export const getUserOrderById = async (req, res, next) => {
  try {
    const userId = req.user._id.toString();
    const order = await Order.findById(req.params.id)
      .populate('buyer', 'firstName lastName email phone')
      .populate({ path: 'items.product', select: 'title titleEn' }).lean();

    if (!order) throw new createError('الطلب غير موجود', 404);

    const isBuyer = order.buyer?._id?.toString() === userId;
    const isSeller = order.items.some(item => (item.seller?._id || item.seller)?.toString() === userId);

    if (!isBuyer && !isSeller && req.user.role !== 'admin') throw new createError('غير مصرح', 403);

    if (isSeller && !isBuyer && req.user.role !== 'admin') {
      order.items = order.items.filter(item => (item.seller?._id || item.seller)?.toString() === userId);
      order.isSellerView = true;
      delete order.secretCode;
    }

    res.json(order);
  } catch (err) { next(err); }
};

export const printInvoice = async (req, res, next) => {
  try {
    const userId = req.user._id.toString();
    const order = await Order.findById(req.params.id)
      .populate('buyer', 'firstName lastName email phone')
      .populate({ path: 'items.product', select: 'title titleEn' }).lean();

    if (!order) throw new createError('الطلب غير موجود', 404);

    const isBuyer = order.buyer?._id?.toString() === userId;
    const isSeller = order.items.some(item => (item.seller?._id || item.seller)?.toString() === userId);

    if (!isBuyer && !isSeller && req.user.role !== 'admin') throw new createError('غير مصرح', 403);

    let invoiceItems = order.items;
    if (isSeller && !isBuyer && req.user.role !== 'admin') {
      invoiceItems = order.items.filter(item => (item.seller?._id || item.seller)?.toString() === userId);
    }

    const sellerSubtotal = invoiceItems.reduce((acc, item) => acc + (item.price * item.quantity), 0);

    const invoiceData = {
      invoiceNumber: `INV-${order._id.toString().slice(-8).toUpperCase()}`,
      orderNumber: order.orderNumber || order._id.toString().slice(-6).toUpperCase(),
      date: order.createdAt,
      buyer: {
        name: `${order.buyer?.firstName || ''} ${order.buyer?.lastName || ''}`.trim(),
        email: order.buyer?.email,
        phone: order.buyer?.phone
      },
      items: invoiceItems.map(item => ({
        product: item.product?.title || item.product?.titleEn,
        quantity: item.quantity, price: item.price, total: item.quantity * item.price,
        color: item.color, size: item.size
      })),
      subtotal: (isSeller && !isBuyer) ? sellerSubtotal : order.subtotal,
      discount: (isSeller && !isBuyer) ? 0 : order.discount,
      shippingFee: (isSeller && !isBuyer) ? 0 : order.shippingFee,
      total: (isSeller && !isBuyer) ? sellerSubtotal : order.total,
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus,
      isSellerInvoice: isSeller && !isBuyer
    };

    res.json(invoiceData);
  } catch (err) { next(err); }
};

export const cashingOrder = async (req, res, next) => {
  // هذه الدالة تم تكرار غرضها في createOrder أعلاه، إذا كنت تحتاجها لتدفق مختلف استخدم نفس نموذج הـ Transactions.
  // تم تحجيمها هنا للحفاظ على التوافقية إن استدعت الحاجة.
  res.status(400).json({ message: "يرجى استخدام مسار إنشاء الطلب الأساسي (createOrder)" });
};

// order.controller.js (داخل دالة processOrderPayout)

export const processOrderPayout = async (req, res, next) => {
  try {
    if (req.user.role !== 'admin' && req.user.role !== 'super_admin') throw new createError("صلاحيات غير كافية", 403);

    const { orderId, amount } = req.body;
    if (!isValidObjectId(orderId)) throw new createError("ID غير صالح", 400);
    if (!amount || amount <= 0) throw new createError("المبلغ غير صالح", 400);

    const order = await Order.findById(orderId).populate('items.seller');
    if (!order) throw new createError("الطلب غير موجود", 404);
    if (order.payoutProcessed) throw new createError("تم تحصيل هذا الطلب مسبقاً", 400);

    const sellerEarningsMap = {};
    order.items.forEach((item) => {
      const sellerId = item.seller._id.toString();
      const itemTotal = item.price * item.quantity;
      if (!sellerEarningsMap[sellerId]) sellerEarningsMap[sellerId] = 0;
      sellerEarningsMap[sellerId] += itemTotal;
    });

    const sellerIds = Object.keys(sellerEarningsMap);

    // تحديد موعد التحرير ليكون بعد 7 أيام من الآن
    const releaseDate = new Date();
    releaseDate.setDate(releaseDate.getDate() + 7);

    for (const sellerId of sellerIds) {
      const sellerAmount = sellerEarningsMap[sellerId]; // المبلغ الخاص بهذا البائع بالتحديد
      await User.findByIdAndUpdate(
        sellerId,
        {
          $inc: { 'wallet.pendingBalance': sellerAmount },
          $set: { 'wallet.lastTransaction': { amount: sellerAmount, date: new Date(), orderId: order._id, type: 'sale' } },
          // إضافة تفاصيل الطلب للمحفظة المعلقة
          $push: {
            'wallet.pendingTransactions': {
              orderId: order._id,
              amount: sellerAmount,
              releaseDate: releaseDate,
              status: 'pending'
            }
          }
        },
      );
    }

    order.payoutProcessed = true;
    order.payoutDate = new Date();
    await order.save();

    (async () => {
      try {
        const io = req.app.get("io");
        for (const sellerId of sellerIds) {
          await createNotifications({
            io, title: '💵 أرباح جديدة',
            message: `إضافة ${amount.toFixed(2)} جنيه لمحفظتك من الطلب #\u2066${order.orderNumber}\u2069`,
            type: 'PAYOUT_COMPLETED', actor: req.user._id, userId: sellerId,
            data: { orderId: order._id }, link: `/vendor/dashbord`,
          });
        }
      } catch (err) { console.error("Notification Error:", err); }
    })();
    res.status(200).json({ message: 'تم تحصيل الطلب وإضافة الرصيد المعلق بنجاح' });
  } catch (error) { next(error); }
};

export const deleteOrder = async (req, res, next) => {
  try {
    if (req.user.role !== 'admin' && req.user.role !== 'super_admin') {
      throw new createError("مرفوض. للإدارة فقط.", 403);
    }

    const { id } = req.params;
    if (!isValidObjectId(id)) throw new createError("معرف الطلب غير صالح", 400);

    const order = await Order.findById(id);
    if (!order) throw new createError("الطلب غير موجود", 404);

    if (order.deliveryStatus !== 'delivered') {
      throw new createError("لا يمكن حذف الطلب إلا بعد اكتماله (تم التوصيل)", 400);
    }

    await Order.findByIdAndDelete(id);

    res.status(200).json({ success: true, message: "تم حذف الطلب بنجاح" });
  } catch (error) {
    next(error);
  }
};

// Admin: set courier data and/or append timeline events on an order's shipment.
// Body: { id, courier?, waybillNumber?, currentStation?, currentStatus?, courierAgent?, branch?, route?, events?: [{title, status?, description?, station?, occurredAt?}], replaceEvents?: boolean }
export const updateShipment = async (req, res, next) => {
  try {
    const { id, events, replaceEvents, ...fields } = req.body || {};
    if (!id || !mongoose.Types.ObjectId.isValid(id)) throw new createError('معرف الطلب غير صالح', 400);

    const order = await Order.findById(id);
    if (!order) throw new createError('الطلب غير موجود', 404);

    const shipment = order.shipment || {};
    const simple = ['courier', 'waybillNumber', 'currentStation', 'currentStatus'];
    simple.forEach((k) => { if (fields[k] !== undefined) shipment[k] = fields[k] || null; });
    if (fields.courierAgent) shipment.courierAgent = { ...(shipment.courierAgent?.toObject?.() || shipment.courierAgent || {}), ...fields.courierAgent };
    if (fields.branch) shipment.branch = { ...(shipment.branch?.toObject?.() || shipment.branch || {}), ...fields.branch };
    if (Array.isArray(fields.route)) {
      shipment.route = fields.route
        .filter((r) => r && (String(r.label || '').trim() || String(r.station || '').trim()))
        .map((r) => ({ label: String(r.label || '').trim(), station: String(r.station || '').trim(), note: String(r.note || '').trim() }));
    }

    if (Array.isArray(events)) {
      const clean = events
        .filter((e) => e && typeof e.title === 'string' && e.title.trim())
        .map((e) => ({
          status: e.status, title: e.title.trim(), description: e.description || '',
          station: e.station || '', occurredAt: e.occurredAt ? new Date(e.occurredAt) : new Date(),
        }));
      shipment.events = replaceEvents ? clean : [...(shipment.events || []), ...clean];
    }
    shipment.lastCheckedAt = new Date();
    order.shipment = shipment;
    await order.save();

    res.status(200).json({ success: true, message: 'تم تحديث بيانات الشحن', data: order.shipment });
  } catch (err) { next(err); }
};
