import crypto from 'crypto';
import mongoose from 'mongoose';
import Review from '../models/review.model.js';
import Product from '../models/product.model.js';

const MIN_COMMENT = 5;
const MAX_COMMENT = 1000;
const MAX_NAME = 60;
const MAX_CONTACT = 120;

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
  createdAt: r.createdAt,
});

// ─── Public: write a review (goes in as pending) ─────────────────────────────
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
        .select('name rating comment createdAt')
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
    return res.json({ reviews, total, page, pages: Math.ceil(total / limit) || 1, counts: byStatus });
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
