import PushSubscription from "../models/pushSubscription.model.js";
import { getVapidPublicKey, isPushEnabled, sendPushToUser } from "../utils/webPush.js";

export const getVapidKey = (req, res) => {
  const publicKey = getVapidPublicKey();
  if (!publicKey) {
    return res.status(503).json({ message: "Push notifications are not configured" });
  }
  res.json({ publicKey });
};

export const subscribe = async (req, res, next) => {
  try {
    const { endpoint, keys } = req.body || {};
    if (!endpoint || !keys?.p256dh || !keys?.auth) {
      return res.status(400).json({ message: "Invalid push subscription" });
    }
    await PushSubscription.findOneAndUpdate(
      { endpoint },
      {
        userId: req.user._id,
        endpoint,
        keys: { p256dh: keys.p256dh, auth: keys.auth },
        userAgent: req.get("user-agent") || "",
      },
      { upsert: true, new: true }
    );
    res.status(201).json({ success: true });
  } catch (err) {
    next(err);
  }
};

// Status for the dashboard: is the server configured, and how many devices does this admin have registered.
export const status = async (req, res, next) => {
  try {
    const devices = await PushSubscription.countDocuments({ userId: req.user._id });
    res.json({ configured: isPushEnabled(), devices });
  } catch (err) {
    next(err);
  }
};

// Sends a test push to this user's own devices only, so the admin can check the phone.
export const sendTest = async (req, res, next) => {
  try {
    if (!isPushEnabled()) {
      return res.status(503).json({ message: "Push notifications are not configured (VAPID keys missing on the server)" });
    }
    const stats = await sendPushToUser(req.user._id, {
      title: "🔔 تجربة إشعار Mirvory",
      body: "لو وصلك الإشعار ده على موبايلك، يبقى طلبات الأوردرات هتوصلك بنفس الطريقة.",
      url: "/admin",
      tag: `test-${Date.now()}`,
    });
    res.json({ success: true, ...stats });
  } catch (err) {
    next(err);
  }
};

export const unsubscribe = async (req, res, next) => {
  try {
    await PushSubscription.deleteOne({
      endpoint: req.body?.endpoint,
      userId: req.user._id,
    });
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
};
