import webpush from "web-push";
import PushSubscription from "../models/pushSubscription.model.js";
import User from "../models/user.model.js";

const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT } = process.env;
const enabled = Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);

if (enabled) {
  webpush.setVapidDetails(
    VAPID_SUBJECT || "mailto:admin@mirvory.net",
    VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY
  );
} else {
  console.warn("[webPush] VAPID keys missing — push notifications disabled.");
}

export const getVapidPublicKey = () => (enabled ? VAPID_PUBLIC_KEY : null);

// Subscriptions that the browser has revoked (404/410) are removed.
export const ADMIN_ROLES = ["admin", "super_admin"];

export const isPushEnabled = () => enabled;

// Sends one payload to the given subscriptions. Returns how many were accepted by the push service.
// "urgency: high" asks the push service to wake the phone right away (new-order alerts).
const deliver = async (subs, payload) => {
  const body = JSON.stringify(payload);
  const stats = { subscriptions: subs.length, sent: 0, failed: 0, removed: 0 };

  await Promise.all(
    subs.map(async (sub) => {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: sub.keys },
          body,
          { TTL: 60 * 60, urgency: "high" }
        );
        stats.sent += 1;
      } catch (err) {
        if (err.statusCode === 404 || err.statusCode === 410) {
          await PushSubscription.deleteOne({ _id: sub._id });
          stats.removed += 1;
        } else {
          stats.failed += 1;
          console.error("[webPush] send failed:", err.statusCode || err.message);
        }
      }
    })
  );
  return stats;
};

// Sends a push to every subscribed device of every admin and super_admin user.
export const sendPushToAdmins = async (payload) => {
  if (!enabled) return null;

  const admins = await User.find({ role: { $in: ADMIN_ROLES } }).select("_id").lean();
  if (admins.length === 0) return null;

  const subs = await PushSubscription.find({
    userId: { $in: admins.map((a) => a._id) },
  }).lean();

  return deliver(subs, payload);
};

// Sends a push only to the devices of one user (used by the "test notification" button).
export const sendPushToUser = async (userId, payload) => {
  if (!enabled) return null;
  const subs = await PushSubscription.find({ userId }).lean();
  return deliver(subs, payload);
};
