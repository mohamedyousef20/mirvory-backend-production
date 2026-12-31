// controllers/guestReturn.controller.js
// Return / exchange requests from a guest order, opened with the tracking token.
// Guests have no account, so the request is keyed to the order's buyer id (the guest
// sentinel for guest orders) and the guest's name + phone are recorded on the request.
import mongoose from 'mongoose';
import ReturnRequest from '../models/returnRequest.model.js';
import Order from '../models/order.model.js';
import GuestOrder from '../models/guestOrder.model.js';
import User from '../models/user.model.js';
import { createNotifications } from '../utils/notification.js';
import createError from '../utils/error.js';

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

export const createGuestReturnRequest = async (req, res, next) => {
  try {
    const {
      trackingToken, itemId, reason, images, type = 'return', exchangeSize, exchangeColor,
      refundMethod, refundAccount, pickupAddress, preferredSlot, notes,
    } = req.body;

    if (!trackingToken || String(trackingToken).trim().length < 10) {
      throw new createError('رمز التتبع غير صالح', 400);
    }
    if (!['return', 'exchange'].includes(type)) throw new createError('نوع الطلب غير صالح', 400);
    if (type === 'exchange' && !String(exchangeSize || '').trim()) {
      throw new createError('يرجى اختيار المقاس البديل للاستبدال', 400);
    }
    if (type === 'return' && refundMethod && !['instapay', 'e_wallet', 'cash'].includes(refundMethod)) {
      throw new createError('طريقة الاسترداد غير صالحة', 400);
    }
    if (type === 'return' && ['instapay', 'e_wallet'].includes(refundMethod) && !String(refundAccount || '').trim()) {
      throw new createError('يرجى إدخال بيانات التحويل', 400);
    }
    if (preferredSlot && !['morning', 'evening'].includes(preferredSlot)) {
      throw new createError('موعد الزيارة غير صالح', 400);
    }
    if (!isValidObjectId(itemId)) throw new createError('بيانات المنتج غير صالحة', 400);
    if (!String(reason || '').trim()) throw new createError('اكتب سبب الإرجاع', 400);

    const guestRecord = await GuestOrder.findOne({ trackingToken: String(trackingToken).trim() }).lean();
    if (!guestRecord) throw new createError('مفيش طلب بالرمز ده', 404);

    const order = await Order.findById(guestRecord.order);
    if (!order) throw new createError('الطلب غير موجود', 404);

    if (order.deliveryStatus !== 'delivered') {
      throw new createError('الطلب لسه ماوصلش. تقدر تطلب إرجاع أو استبدال بعد الاستلام.', 400);
    }

    if (order.deliveredAt) {
      const daysSinceDelivery = Math.floor((new Date() - new Date(order.deliveredAt)) / (1000 * 60 * 60 * 24));
      if (daysSinceDelivery > 14) {
        throw new createError(`انتهت فترة الإرجاع المسموحة (14 يومًا). مضت ${daysSinceDelivery} يومًا منذ التسليم`, 400);
      }
    }

    const orderItem = order.items.find((item) => item._id.toString() === String(itemId));
    if (!orderItem) throw new createError('العنصر المحدد غير موجود في بيانات هذا الطلب', 404);

    const existingReturnRequest = await ReturnRequest.findOne({
      order: order._id,
      item: orderItem._id,
      status: { $in: ['pending', 'approved', 'processing'] },
    }).lean();
    if (existingReturnRequest) {
      throw new createError('فيه طلب إرجاع شغال بالفعل على العنصر ده. تابعه من صفحة تتبع الطلب أو كلمنا على واتساب.', 400);
    }

    const recentlyRejected = await ReturnRequest.findOne({
      order: order._id,
      item: orderItem._id,
      status: 'rejected',
      createdAt: { $gte: new Date(Date.now() - 48 * 60 * 60 * 1000) },
    }).lean();
    if (recentlyRejected) {
      throw new createError('تم رفض طلب سابق للعنصر ده مؤخراً. جرّب تاني بعد 48 ساعة من الرفض.', 400);
    }

    const guestLine = `طلب ضيف: ${guestRecord.guestName || order.deliveryInfo?.fullName || ''} — ${guestRecord.guestPhone || ''}`.trim();
    const combinedNotes = [guestLine, String(notes || '').trim()].filter(Boolean).join(' | ');

    const returnRequest = new ReturnRequest({
      user: order.buyer,
      order: order._id,
      product: orderItem.product,
      seller: orderItem.seller,
      reason: String(reason).trim(),
      item: orderItem._id,
      images: Array.isArray(images) ? images : [],
      status: 'pending',
      type,
      exchangeSize: type === 'exchange' ? String(exchangeSize).trim() : null,
      exchangeColor: type === 'exchange' ? (exchangeColor || null) : null,
      refundMethod: type === 'return' ? (refundMethod || null) : null,
      refundAccount: type === 'return' ? (refundAccount || null) : null,
      pickupAddress: pickupAddress || order.deliveryInfo?.address || null,
      preferredSlot: preferredSlot || null,
      notes: combinedNotes,
    });

    await returnRequest.save();

    // Tell the admin, the same way an account holder's request does.
    (async () => {
      try {
        const io = req.app.get('io');
        const admin = await User.findOne({ role: 'admin' }).lean();
        if (!admin) return;
        await createNotifications({
          io,
          title: '📦 طلب استرجاع جديد من ضيف',
          message: `طلب استرجاع من ${guestRecord.guestName || 'ضيف'} للطلب #${order.orderNumber || order._id.toString().slice(-6)}`,
          type: 'RETURN_REQUESTED',
          userId: admin._id.toString(),
          data: { returnId: returnRequest._id, orderId: order._id },
          link: `/admin/returns/${returnRequest._id}`,
        });
      } catch (err) {
        console.error('Guest return notification error:', err.message);
      }
    })();

    return res.status(201).json({
      success: true,
      message: 'تم تقديم طلب الإرجاع بنجاح',
      data: {
        _id: returnRequest._id,
        status: returnRequest.status,
        type: returnRequest.type,
        orderNumber: order.orderNumber,
      },
    });
  } catch (error) {
    next(error);
  }
};

export default { createGuestReturnRequest };
