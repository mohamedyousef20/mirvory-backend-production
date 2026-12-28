import crypto from 'crypto';
import mongoose from 'mongoose';
import Review from '../models/review.model.js';
import Product from '../models/product.model.js';
import ReviewBlock from '../models/reviewBlock.model.js';
import jwt from 'jsonwebtoken';
import User from '../models/user.model.js';

const MIN_COMMENT = 5;
const MAX_COMMENT = 1000;
const MAX_NAME = 60;
const MAX_CONTACT = 120;

const clientIp = (req) => {
  const forwarded = (req.headers['x-forwarded-for'] || '').toString().split(',')[0].trim();
  return forwarded || req.ip || '';
};

const hashIp = (req) => crypto.createHash('sha256').update(`ip|${clientIp(req)}`).digest('hex').slice(0, 40);

const normPhone = (value) => {
  const digits = String(value || '').replace(/[^\d+]/g, '');
  return digits.replace(/\D/g, '').length >= 8 ? digits : '';
};

const normEmail = (value) => {
  const email = String(value || '').trim().toLowerCase();
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? email : '';
};

// Every identifier this submission can be tied to.
const identifiersFor = (req, contact) => {
  const list = [];
  const phone = normPhone(contact);
  if (phone) list.push(`phone:${phone}`);
  const email = normEmail(contact);
  if (email) list.push(`email:${email}`);
  const ipHash = hashIp(req);
  if (ipHash) list.push(`ip:${ipHash}`);
  if (req.user?._id) list.push(`user:${String(req.user._id)}`);
  return list;
};

const findBlock = async (identifiers) => {
  if (!identifiers.length) return null;
  return ReviewBlock.findOne({ identifier: { $in: identifiers } }).lean();
};

// A visitor may be signed in. Never fail the request if they are not.
const readOptionalUser = async (req) => {
  try {
    const token = req.cookies?.accessToken || (req.headers.authorization?.startsWith('Bearer') ? req.headers.authorization.split(' ')[1] : null);
    if (!token) return;
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const user = await User.findById(decoded.id).select('_id').lean();
    if (user) req.user = user;
  } catch {
    /* a guest is fine */
  }
};

const hashVisitor = (req, productId) => {
  const forwarded = (req.headers['x-forwarded-for'] || '').toString().split(',')[0].trim();
  const ip = forwarded || req.ip || '';
  const ua = (req.headers['user-agent'] || '').toString().slice(0, 120);
  return crypto.createHash('sha256').update(`${ip}|${productId}|${ua}`).digest('hex').slice(0, 40);
};

// Cheap, explainable spam screen: no CAPTCHA, nothing that blocks a real customer.
const spamReason = (text) => {
  const t = String(text || '');
  if (/(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|me|shop|link|xyz|info)\b)/i.test(t)) return 'links';
  if (/(.)\1{6,}/.test(t)) return 'repeat';
  if ((t.match(/[\u0600-\u06FFa-zA-Z]/g) || []).length < 3) return 'letters';
  if (/(viagra|casino|loan|bitcoin|crypto|followers|escort|سكس|قمار|مراهنات)/i.test(t)) return 'words';
  return null;
};

const publicReview = (r) => ({
  _id: r._id,
  name: r.name,
  rating: r.rating,
  comment: r.comment,
  source: r.source || '',
  createdAt: r.createdAt,
});

// ─── Public: write a review (goes in as pending) ─────────────────────────────
// ─── Admin: the shop owner adds a review himself (published straight away) ───
// He types the words and names the source, so the review is his own act and the
// product page can show where the words came from.
export const createReviewAsAdmin = async (req, res) => {
  try {
    const { productId, name, rating, comment, source } = req.body || {};
    if (!productId || !mongoose.Types.ObjectId.isValid(String(productId))) {
      return res.status(400).json({ message: 'المنتج غير موجود.' });
    }
    const product = await Product.findById(productId).select('_id').lean();
    if (!product) return res.status(404).json({ message: 'المنتج غير موجود.' });
    const cleanName = String(name || '').trim();
    const cleanComment = String(comment || '').trim();
    const cleanSource = String(source || '').trim();
    const stars = Number(rating);
    if (cleanName.length < 2 || cleanName.length > MAX_NAME) {
      return res.status(400).json({ message: 'اكتب اسم صاحب التقييم (2 إلى 60 حرف).' });
    }
    if (!Number.isFinite(stars) || stars < 1 || stars > 5) {
      return res.status(400).json({ message: 'اختار تقييم من 1 إلى 5 نجوم.' });
    }
    if (cleanComment.length < 1 || cleanComment.length > MAX_COMMENT) {
      return res.status(400).json({ message: 'اكتب نص التقييم (حتى ' + MAX_COMMENT + ' حرف).' });
    }
    if (cleanSource.length > 60) {
      return res.status(400).json({ message: 'اسم المصدر طويل جدًا.' });
    }
    const review = await Review.create({
      product,
      name: cleanName,
      comment: cleanComment,
      rating: stars,
      source: cleanSource,
      addedByAdmin: true,
      status: 'approved',
      moderatedAt: new Date(),
      moderatedBy: req.user?._id || null,
    });
    return res.status(201).json({ review: publicReview(review) });
  } catch (error) {
    console.error('createReviewAsAdmin', error);
    return res.status(500).json({ message: 'حصلت مشكلة، جرب تاني.' });
  }
};

export const createReview = async (req, res) => {
  try {
    const { productId, name, contact, rating, comment } = req.body || {};
    if (!productId || !mongoose.Types.ObjectId.isValid(String(productId))) {
      return res.status(400).json({ message: 'المنتج غير موجود.' });
    }
    const product = await Product.findById(productId).select('_id').lean();
    if (!product) return res.status(404).json({ message: 'المنتج غير موجود.' });

    const cleanName = String(name || '').trim();
    const cleanComment = String(comment || '').trim();
    const cleanContact = String(contact || '').trim();
    const stars = Number(rating);

    if (cleanName.length < 2) return res.status(400).json({ message: 'اكتب اسمك (حرفين على الأقل).' });
    if (cleanName.length > MAX_NAME) return res.status(400).json({ message: 'الاسم طويل جدًا.' });
    if (!Number.isFinite(stars) || stars < 1 || stars > 5) {
      return res.status(400).json({ message: 'اختر تقييم من 1 إلى 5 نجوم.' });
    }
    if (cleanComment.length < MIN_COMMENT) {
      return res.status(400).json({ message: 'اكتب تعليق أطول شوية (5 حروف على الأقل).' });
    }
    if (cleanComment.length > MAX_COMMENT) {
      return res.status(400).json({ message: `التعليق أطول من ${MAX_COMMENT} حرف.` });
    }
    if (cleanContact.length > MAX_CONTACT) {
      return res.status(400).json({ message: 'رقم الهاتف أو الإيميل طويل جدًا.' });
    }

    const spam = spamReason(cleanComment);
    if (spam) {
      const messages = {
        links: 'مش بنقبل روابط داخل التعليقات.',
        repeat: 'التعليق فيه تكرار غريب، اكتبه بشكل طبيعي.',
        letters: 'اكتب تعليق واضح بالحروف.',
        words: 'التعليق فيه كلمات ممنوعة.',
      };
      return res.status(400).json({ message: messages[spam] || 'التعليق مرفوض.' });
    }

    await readOptionalUser(req);

    const identifiers = identifiersFor(req, cleanContact);
    const block = await findBlock(identifiers);
    if (block) {
      return res.status(403).json({
        message: 'مش مسموح لك تكتب تقييمات على الموقع. لو في حاجة غلط كلم خدمة العملاء.',
        blocked: true,
      });
    }

    const visitorHash = hashVisitor(req, String(productId));
    const existing = await Review.findOne({ product: productId, visitorHash }).select('_id status').lean();
    if (existing) {
      return res.status(409).json({ message: 'انت كتبت تقييم للمنتج ده قبل كده.' });
    }

    const review = await Review.create({
      product: productId,
      name: cleanName,
      contact: cleanContact,
      rating: Math.round(stars),
      comment: cleanComment,
      status: 'pending',
      visitorHash,
      ipHash: hashIp(req),
      user: req.user?._id || null,
    });

    return res.status(201).json({
      message: 'تم إرسال تقييمك، هيظهر على الموقع بعد المراجعة.',
      review: publicReview(review),
    });
  } catch (error) {
    console.error('createReview', error);
    return res.status(500).json({ message: 'حصلت مشكلة، جرب تاني.' });
  }
};

// ─── Public: approved reviews + summary for one product ──────────────────────
export const getProductReviews = async (req, res) => {
  try {
    const { productId } = req.params;
    if (!productId || !mongoose.Types.ObjectId.isValid(String(productId))) {
      return res.status(400).json({ message: 'المنتج غير موجود.' });
    }
    const product = new mongoose.Types.ObjectId(String(productId));
    const [reviews, agg] = await Promise.all([
      Review.find({ product, status: 'approved' })
        .sort({ createdAt: -1 })
        .limit(50)
        .select('name rating comment source createdAt')
        .lean(),
      Review.aggregate([
        { $match: { product, status: 'approved' } },
        { $group: { _id: null, average: { $avg: '$rating' }, count: { $sum: 1 } } },
      ]),
    ]);
    const summary = agg[0]
      ? { average: Math.round(agg[0].average * 10) / 10, count: agg[0].count }
      : { average: 0, count: 0 };
    return res.json({ reviews: reviews.map(publicReview), summary });
  } catch (error) {
    console.error('getProductReviews', error);
    return res.status(500).json({ message: 'حصلت مشكلة، جرب تاني.' });
  }
};

// ─── Admin: list with status filter ─────────────────────────────────────────
export const listReviews = async (req, res) => {
  try {
    const status = String(req.query.status || 'pending');
    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || '20'), 10) || 20));
    const filter = ['pending', 'approved', 'rejected'].includes(status) ? { status } : {};
    const [reviews, total, counts] = await Promise.all([
      Review.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate('product', 'title image colors')
        .lean(),
      Review.countDocuments(filter),
      Review.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    ]);
    const byStatus = { pending: 0, approved: 0, rejected: 0 };
    counts.forEach((c) => { if (byStatus[c._id] !== undefined) byStatus[c._id] = c.count; });
    const blockedIdentifiers = await ReviewBlock.find({ kind: { $in: ['phone', 'email', 'user'] } }).select('identifier').lean();
    const blockedSet = new Set(blockedIdentifiers.map((b) => b.identifier));
    const withBlocked = reviews.map((r) => {
      const phone = normPhone(r.contact);
      const email = normEmail(r.contact);
      const isBlocked =
        (phone && blockedSet.has(`phone:${phone}`)) ||
        (email && blockedSet.has(`email:${email}`)) ||
        (r.user && blockedSet.has(`user:${String(r.user)}`)) ||
        (r.ipHash && blockedSet.has(`ip:${r.ipHash}`)) || false;
      return { ...r, blocked: Boolean(isBlocked) };
    });
    return res.json({ reviews: withBlocked, total, page, pages: Math.ceil(total / limit) || 1, counts: byStatus });
  } catch (error) {
    console.error('listReviews', error);
    return res.status(500).json({ message: 'حصلت مشكلة، جرب تاني.' });
  }
};

export const pendingReviewCount = async (req, res) => {
  try {
    const count = await Review.countDocuments({ status: 'pending' });
    return res.json({ count });
  } catch (error) {
    console.error('pendingReviewCount', error);
    return res.status(500).json({ message: 'حصلت مشكلة، جرب تاني.' });
  }
};

export const updateReviewStatus = async (req, res) => {
  try {
    const { status } = req.body || {};
    if (!['pending', 'approved', 'rejected'].includes(String(status))) {
      return res.status(400).json({ message: 'حالة غير صحيحة.' });
    }
    const review = await Review.findByIdAndUpdate(
      req.params.id,
      { status, moderatedAt: new Date(), moderatedBy: req.user?._id || null },
      { new: true }
    ).lean();
    if (!review) return res.status(404).json({ message: 'التقييم غير موجود.' });
    return res.json({ message: 'تم التحديث.', review });
  } catch (error) {
    console.error('updateReviewStatus', error);
    return res.status(500).json({ message: 'حصلت مشكلة، جرب تاني.' });
  }
};

export const deleteReview = async (req, res) => {
  try {
    const review = await Review.findByIdAndDelete(req.params.id).lean();
    if (!review) return res.status(404).json({ message: 'التقييم غير موجود.' });
    return res.json({ message: 'تم الحذف.' });
  } catch (error) {
    console.error('deleteReview', error);
    return res.status(500).json({ message: 'حصلت مشكلة، جرب تاني.' });
  }
};


// ─── Admin: block the author of a review, everywhere ────────────────────────
export const blockReviewAuthor = async (req, res) => {
  try {
    const reason = String(req.body?.reason || '').trim().slice(0, 300);
    const review = await Review.findById(req.params.id).lean();
    if (!review) return res.status(404).json({ message: 'التقييم غير موجود.' });

    const identifiers = [];
    const phone = normPhone(review.contact);
    if (phone) identifiers.push({ identifier: `phone:${phone}`, kind: 'phone' });
    const email = normEmail(review.contact);
    if (email) identifiers.push({ identifier: `email:${email}`, kind: 'email' });
    if (review.ipHash) identifiers.push({ identifier: `ip:${review.ipHash}`, kind: 'ip' });
    if (review.user) identifiers.push({ identifier: `user:${String(review.user)}`, kind: 'user' });

    if (!identifiers.length) {
      return res.status(400).json({ message: 'مفيش بيانات كفاية لحظر صاحب التقييم.' });
    }

    await Promise.all(
      identifiers.map((item) =>
        ReviewBlock.findOneAndUpdate(
          { identifier: item.identifier },
          {
            $set: {
              kind: item.kind,
              label: review.name || '',
              reason,
              sourceReview: review._id,
              createdBy: req.user?._id || null,
            },
          },
          { upsert: true, new: true, setDefaultsOnInsert: true }
        )
      )
    );

    await Review.findByIdAndUpdate(review._id, {
      status: 'rejected',
      moderatedAt: new Date(),
      moderatedBy: req.user?._id || null,
    });

    return res.json({ message: 'تم حظر صاحب التقييم ومنعه من الكتابة.', blocked: identifiers.length });
  } catch (error) {
    console.error('blockReviewAuthor', error);
    return res.status(500).json({ message: 'حصلت مشكلة، جرب تاني.' });
  }
};

export const listBlocks = async (req, res) => {
  try {
    const blocks = await ReviewBlock.find({}).sort({ createdAt: -1 }).limit(200).lean();
    return res.json({ blocks });
  } catch (error) {
    console.error('listBlocks', error);
    return res.status(500).json({ message: 'حصلت مشكلة، جرب تاني.' });
  }
};

export const unblock = async (req, res) => {
  try {
    const removed = await ReviewBlock.findByIdAndDelete(req.params.id).lean();
    if (!removed) return res.status(404).json({ message: 'الحظر غير موجود.' });
    return res.json({ message: 'تم فك الحظر.' });
  } catch (error) {
    console.error('unblock', error);
    return res.status(500).json({ message: 'حصلت مشكلة، جرب تاني.' });
  }
};
