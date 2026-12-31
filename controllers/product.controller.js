import Category from '../models/category.model.js';
import { productEditFields } from '../utils/productEdit.js';
import Product from '../models/product.model.js';
import Review from '../models/review.model.js';
import User from '../models/user.model.js';
import mongoose from 'mongoose';
import { createNotifications } from '../utils/notification.js';
import createError from '../utils/error.js';
import { formatPaginationResponse } from '../middlewares/pagination.js';
import { withStableTiebreaker } from '../utils/pagination.js';
import cloudinary from '../config/cloudinary.js';
import { isValidTier, TIER_NOTE_MAX } from '../utils/productTiers.js';
import { normalizeColors, toClientProduct } from '../utils/inventory.js';
import AuditLogService from '../services/auditLog.service.js';
import { buildProductFilter, buildProductFacets } from '../utils/productFilters.js';

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

// ==========================================
// 📦 PRODUCT CRUD & MANAGEMENT
// ==========================================
// ---------------------------------------------------------------------------
// Multi-store scoping (additive, Mirvory-safe).
// Only the storefronts listed here are scoped. A missing header, "mirvory", or
// any unknown slug returns null, and every query below then behaves exactly as
// it did before this feature existed. Existing products carry no `store` value,
// so a Mirvory request never filters on it.
// ---------------------------------------------------------------------------
const SCOPED_STORES = ["se7en", "av"];

const storeScope = (req) => {
  const raw = (req.headers["x-store-slug"] || "").toString().trim().toLowerCase();
  return SCOPED_STORES.includes(raw) ? raw : null;
};

// Where a written product belongs: explicit body value first, then the storefront
// header, then Mirvory. Anything unrecognised is Mirvory, never a new store.
const storeForWrite = (req, productData = {}) => {
  const raw = (productData.store || req.headers["x-store-slug"] || "").toString().trim().toLowerCase();
  return SCOPED_STORES.includes(raw) ? raw : "mirvory";
};

export const createProduct = async (req, res, next) => {
  console.log('>>start')
  try {
    const productData = req.body.data || req.body;

    if (!productData.title || !productData.description || !productData.price || !productData.category) {
      throw new createError("جميع الحقول الأساسية (الاسم، الوصف، السعر، القسم) مطلوبة", 400);
    }
    if (!isValidObjectId(productData.category)) throw new createError("القسم المحدد غير صالح", 400);

    // v5: images, sizes and stock live inside each color. Global images[]/sizes[] are not accepted anymore.
    const colors = normalizeColors(productData.colors);

    const price = parseFloat(productData.price);
    const discountPercentage = parseFloat(productData.discountPercentage) || 0;
    const discountAmount = price * (discountPercentage / 100);
    const discountedPrice = price - discountAmount;

    let multiplier = 0.90;
    if (!discountedPrice || discountedPrice <= 0) {
      multiplier = 0.90;
    } else if (discountedPrice < 300) {
      multiplier = 0.82;
    } else if (discountedPrice >= 300 && discountedPrice <= 799) {
      multiplier = 0.85;
    } else if (discountedPrice >= 800 && discountedPrice <= 1999) {
      multiplier = 0.88;
    }

    const sellerPercentage = discountedPrice * multiplier;
    const videoUrl =
      typeof productData.videoUrl === 'string'
        ? productData.videoUrl.trim()
        : '';

    if (videoUrl) {
      try {
        const parsedUrl = new URL(videoUrl);

        if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
          throw new Error('Invalid protocol');
        }
      } catch {
        throw new createError('رابط الفيديو غير صالح', 400);
      }
    }

    // Tier fields: admin only, validated like on update.
    const tierAdmin = ['admin', 'super_admin'].includes(req.user.role);
    const tier = tierAdmin && typeof productData.tier === 'string' ? productData.tier.trim() : '';
    const tierNote = tierAdmin && typeof productData.tierNote === 'string' ? productData.tierNote.trim() : '';
    if (!isValidTier(tier)) throw new createError('tier: invalid value', 400);
    if (tierNote.length > TIER_NOTE_MAX) throw new createError(`tierNote: text up to ${TIER_NOTE_MAX} characters`, 400);

    const product = await Product.create({
      seller: req.user._id,
      store: storeForWrite(req, productData),
      title: productData.title,
      description: productData.description,
      videoUrl,
      colors,
      price,
      discountPercentage,
      discountedPrice,
      tier,
      tierNote,
      category: productData.category,
      status: 'pending',
      isApproved: false,
      sellerPercentage,
      isFeatured:
        productData.isFeatured === 'true' ||
        productData.isFeatured === true,
      // `quantity` is derived from colors[].sizes[].quantity by the model's pre-save hook
    });


    await product.populate('category', 'name nameEn');
    await product.populate('seller', 'firstName lastName email');

    // 🔔 NOTIFICATION: Product Submitted for Review
    (async () => {
      try {
        const io = req.app.get("io");
        const admin = await User.findOne({ role: 'admin' }).select('_id');

        await createNotifications({
          io, title: '📦 منتج جديد للمراجعة',
          message: `تم إضافة منتج جديد "${product.title}" بواسطة ${product.seller.firstName}`,
          type: 'PRODUCT_SUBMITTED',
          actor: req.user._id,
          userId: admin._id.toString(),
          data: { productId: product._id }, link: `/products/${product._id}`,
        });

      } catch (err) { console.error("Notification Error:", err); }
    })();

    res.status(201).json({ success: true, message: 'تم إضافة المنتج وهو قيد المراجعة', product: toClientProduct(product) });
  } catch (error) {
    if (error.code === 11000) return next(new createError("يوجد منتج مشابه بالفعل", 400));
    next(error);
  }
};

export const updateProduct = async (req, res, next) => {
  try {
    const productId = req.params.id
    if (!isValidObjectId(productId)) throw new createError("معرف المنتج غير صالح", 400);

    const product = await Product.findById(productId);

    if (!product) throw new createError("المنتج غير موجود", 404);

    // Check authorization: admin can edit any product, seller can only edit their own
    if (product.seller.toString() !== req.user._id.toString() && req.user.role !== 'admin' && req.user.role !== 'super_admin') {
      throw new createError("غير مصرح لك بتحديث هذا المنتج", 403);
    }

    const updates = req.body;

    // Parse JSON fields if they come as strings (FormData)
    const parsedUpdates = { ...updates };
    ['colors', 'deletedColorImages'].forEach(field => {
      if (parsedUpdates[field] && typeof parsedUpdates[field] === 'string') {
        try { parsedUpdates[field] = JSON.parse(parsedUpdates[field]); } catch (e) { /* validated below */ }
      }
    });

    const isAdminEditor = ['admin', 'super_admin'].includes(req.user.role);
    const fields = productEditFields(parsedUpdates, isAdminEditor);
    if (parsedUpdates.category !== undefined) {
      if (!isValidObjectId(parsedUpdates.category) || !await Category.exists({ _id: parsedUpdates.category })) {
        throw new createError('القسم المحدد غير موجود', 400);
      }
      fields.category = parsedUpdates.category;
    }
    if (parsedUpdates.colors !== undefined) {
      product.colors = normalizeColors(parsedUpdates.colors);
      product.needsStockReview = false;
      // Do not destroy image assets while editing: another product may use them,
      // and a later validation/database failure must leave the original intact.
    }
    Object.assign(product, fields);
    // Multi-store: an admin may move a product between stores; nothing else does.
    if (isAdminEditor && parsedUpdates.store !== undefined) {
      const nextStore = String(parsedUpdates.store).trim().toLowerCase();
      if (!['mirvory', 'se7en', 'av'].includes(nextStore)) throw new createError('store: invalid value', 400);
      product.store = nextStore;
    }
    if (isAdminEditor) {
      if (fields.status === 'deleted' || fields.status === 'pending' || fields.isApproved === false) {
        product.isApproved = false;
        if (product.status !== 'deleted') product.status = 'pending';
      } else if (fields.isApproved === true) {
        product.status = 'available';
      }
    }

    // Product video link (YouTube). Empty string clears it. Only http(s) links are accepted.
    if (parsedUpdates.videoUrl !== undefined && parsedUpdates.videoUrl !== null) {
      const nextVideoUrl = String(parsedUpdates.videoUrl).trim();
      if (nextVideoUrl) {
        let okUrl = false;
        try { okUrl = ['http:', 'https:'].includes(new URL(nextVideoUrl).protocol); } catch { okUrl = false; }
        if (!okUrl) throw new createError('رابط الفيديو غير صالح', 400);
      }
      product.videoUrl = nextVideoUrl;
    }

    // Set reapproval status for non-admin updates
    const requiresReapproval = req.user.role !== 'admin' && req.user.role !== 'super_admin';
    if (requiresReapproval) {
      product.isApproved = false;
      product.status = 'pending';
    }

    const updatedProduct = await product.save();
    await updatedProduct.populate('category', 'name nameEn');
    await updatedProduct.populate('seller', 'firstName lastName email');

    // 🔔 NOTIFICATION: Product Updated Pending Review
    if (requiresReapproval) {
      (async () => {
        try {
          const io = req.app.get("io");
          const admin = await User.findOne({ role: 'admin' }).select('_id');
          await createNotifications({
            io, title: '📦 تحديث منتج للمراجعة',
            message: `تم تعديل منتج "${updatedProduct.title}" ويحتاج إلى مراجعة جديدة`,
            type: 'PRODUCT_UPDATED', actor: req.user._id,
            userId: admin._id.toString(),
            data: { productId: updatedProduct._id }, link: `/admin/products/${updatedProduct._id}`,
          });

        } catch (err) { console.error(err); }
      })();
    }

    res.status(200).json({ success: true, message: 'تم تحديث المنتج بنجاح', product: toClientProduct(updatedProduct) });
  } catch (error) { next(error); }
};

export const deleteProduct = async (req, res, next) => {
  try {
    // The id may come in the body (legacy callers) or in the URL.
    const id = req.body?.id || req.params?.productId || req.params?.id;
    if (!isValidObjectId(id)) throw new createError("معرف المنتج غير صالح", 400);

    const product = await Product.findById(id);
    if (!product) throw new createError("المنتج غير موجود", 404);

    const isAdminUser = ['admin', 'super_admin'].includes(req.user.role);
    const isOwner = product.seller.toString() === req.user._id.toString();

    // Admins/Super Admins may delete ANY products (whatever the seller is).
    // Sellers may delete only their own products. Everyone else is refused.
    if (!isAdminUser && !isOwner) {
      throw new createError("غير مصرح لك بحذف هذا المنتج", 403);
    }

    if (product.status === 'deleted') {
      return res.status(200).json({ success: true, message: 'هذا المنتج محذوف بالفعل', alreadyDeleted: true });
    }

    // 🚨 الحذف المنطقي Soft Delete لحماية استقرار قواعد البيانات المالية:
    // orders/invoices keep their own snapshot (title/price/color/image), so past
    // orders and financial records stay intact after this delete.
    const previousStatus = product.status;
    product.status = 'deleted';
    product.isApproved = false;
    await product.save();

    // Admin actions are documented in the existing audit log (best-effort).
    if (isAdminUser) {
      try {
        await AuditLogService.logAction({
          adminId: req.user._id,
          actionType: 'product_delete',
          entityType: 'product',
          entityId: product._id,
          oldValue: { status: previousStatus, isApproved: true, seller: product.seller, title: product.title },
          newValue: { status: 'deleted', isApproved: false, deletedByAdmin: true },
          reason: req.body?.reason || 'حذف منتج من لوحة الإدارة',
          ipAddress: AuditLogService.getClientIP(req),
          userAgent: AuditLogService.getUserAgent(req),
          metadata: { sellerId: product.seller, productTitle: product.title },
        });
      } catch (auditError) {
        console.error('AUDIT_LOG_ERROR (product_delete):', auditError.message);
      }
    }

    res.status(200).json({
      success: true,
      message: isAdminUser && !isOwner
        ? 'تم حذف المنتج منطقياً بواسطة الإدارة مع الحفاظ على سجل الطلبات'
        : 'تم إيقاف وحذف المنتج منطقياً لضمان سلامة الفواتير المرتبطة',
      productId: product._id,
    });
  } catch (error) { next(error); }
};

// ==========================================
// 🛡 ADMIN APPROVALS
// ==========================================
export const approveProduct = async (req, res, next) => {
  try {
    if (req.user.role !== 'admin' && req.user.role !== 'super_admin') throw new createError("مرفوض. للإدارة فقط.", 403);

    const id = req.params.id || req.body.id;
    if (!isValidObjectId(id)) throw new createError("معرف المنتج غير صالح", 400);

    const product = await Product.findByIdAndUpdate(
      id, { isApproved: true, status: "available", reason: null }, { new: true }
    ).populate("category", "name nameEn").populate("seller", "_id firstName lastName");

    if (!product) throw new createError("المنتج غير موجود", 404);

    (async () => {
      try {
        // ⚠️ تأكد من جلب الـ io في أول الدالة
        const io = req.app.get("io");

        // عدل استدعاء الدالة المساعدة ليكون هكذا:
        await createNotifications({
          io,
          title: "تم قبول منتجك",
          message: `تمت الموافقة على المنتج "${product.title}" وهو معروض الآن للبيع.`,
          type: "PRODUCT_APPROVED",
          actor: req.user._id,             // المعرف بتاع الإدمن اللي وافق
          userId: product.seller._id.toString(),
          data: { productId: product._id },
          link: `/vendor/dashbord`         // الرابط اللي التاجر هيروح عليه لما يضغط
        });
      } catch (err) { console.error(err); }
    })();

    res.status(200).json({ success: true, message: "تمت الموافقة على المنتج بنجاح", product });
  } catch (error) { next(error); }
};



export const rejectProduct = async (req, res, next) => {
  try {
    if (req.user.role !== 'admin' && req.user.role !== 'super_admin') throw new createError("مرفوض. للإدارة فقط.", 403);

    const { id, reason } = req.body;
    if (!isValidObjectId(id)) throw new createError("معرف المنتج غير صالح", 400);
    if (!reason || reason.trim() === '') throw new createError("يجب توضيح سبب الرفض", 400);

    const product = await Product.findByIdAndUpdate(
      id, { isApproved: false, status: "rejected", reason: reason.trim() }, { new: true }
    ).populate("category", "name nameEn").populate("seller", "_id firstName lastName");

    if (!product) throw new createError("المنتج غير موجود", 404);

    (async () => {
      try {
        const io = req.app.get("io");
        await createNotifications({
          io, title: "❌ تم رفض منتجك",
          message: `تم رفض منتج "${product.title}". السبب: ${reason}`,
          type: "PRODUCT_REJECTED", actor: req.user._id, userIds: [product.seller._id.toString()], // ✅ تم التعديل
          data: { productId: product._id, reason }, link: `/seller/products/${product._id}`,
        });
      } catch (err) { console.error(err); }
    })();

    res.status(200).json({ success: true, message: "تم رفض المنتج وإشعار البائع", product });
  } catch (error) { next(error); }
};

export const trustProduct = async (req, res, next) => {
  try {
    if (req.user.role !== 'admin' && req.user.role !== 'super_admin') throw new createError("مرفوض. للإدارة فقط.", 403);

    const id = req.params.id || req.body.id;
    if (!isValidObjectId(id)) throw new createError("معرف المنتج غير صالح", 400);

    const product = await Product.findByIdAndUpdate(
      id, { isTrusted: true }, { new: true }
    )

    if (!product) throw new createError("المنتج غير موجود", 404);

    (async () => {
      try {
        const io = req.app.get("io");
        await createNotifications({
          io, title: "✅ تم توثيق  منتجك",
          message: `تم توثيق منتجك "${product.title}" وهو معروض الآن للبيع.`,
          type: "PRODUCT_UPDATED", actor: req.user._id,
          userIds: product.seller._id.toString(), // ✅ تم التعديل
          data: { productId: product._id }, link: `/products/${product._id}`,
        });
      } catch (err) { console.error(err); }
    })();

    res.status(200).json({ success: true, message: "تمت التوثيق على المنتج بنجاح", product });
  } catch (error) { next(error); }
};
// ==========================================
// 🔍 GETTERS & LISTINGS (Optimized with .lean())
// ==========================================
export const getProducts = async (req, res, next) => {
  try {
    const { page, limit, skip } = req.pagination;
    const sortObj = withStableTiebreaker(req.sort);
    const filterObj = req.filter || {};

    const filter = {
      isApproved: true,
      status: "available",
    };

    // Price Filter
    if (
      filterObj.minPrice !== undefined ||
      filterObj.maxPrice !== undefined
    ) {
      filter.price = {};

      if (filterObj.minPrice !== undefined) {
        filter.price.$gte = Number(filterObj.minPrice);
      }

      if (filterObj.maxPrice !== undefined) {
        filter.price.$lte = Number(filterObj.maxPrice);
      }
    }

    // Add remaining filters
    Object.keys(filterObj).forEach((key) => {
      if (key !== "minPrice" && key !== "maxPrice") {
        filter[key] = filterObj[key];
      }
    });

    // Search + facet filters (size / color / rating / text) are resolved in the
    // database through the shared builder, so the WHOLE matching set is filtered
    // before pagination — never only the products of the current page.
    const { filter: facetFilter } = buildProductFilter(req.query);
    Object.keys(facetFilter).forEach((key) => {
      if (key === 'isApproved' || key === 'status') return; // already enforced
      if (key === '$or') { filter.$and = [...(filter.$and || []), { $or: facetFilter.$or }]; return; }
      filter[key] = facetFilter[key];
    });

    const scope = storeScope(req);
    if (scope) filter.store = scope;

    const [total, products] = await Promise.all([
      Product.countDocuments(filter),
      Product.find(filter)
        .select('title colors price discountedPrice discountPercentage ratings seller category status sold quantity tier tierNote')
        .populate('seller', 'firstName lastName')
        .populate('category', 'name')
        .sort(sortObj)
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    res.status(200).json(formatPaginationResponse(products.map(toClientProduct), total, req.pagination));
  } catch (error) { next(error); }
};

// GET /api/products/filters/facets — available sizes / colors / price bounds
// for the storefront filter panel (computed on the DB, honours the active filters).
export const getProductFilterFacets = async (req, res, next) => {
  try {
    const { filter } = buildProductFilter(req.query);
    const scope = storeScope(req);
    if (scope) filter.store = scope;
    const facets = await buildProductFacets(Product, filter);
    res.status(200).json({ success: true, data: facets });
  } catch (error) { next(error); }
};

export const getProductsForAdmin = async (req, res, next) => {
  try {
    if (req.user.role !== 'admin' && req.user.role !== 'super_admin') throw new createError("مرفوض", 403);
    const { page, limit, skip } = req.pagination;
    const sortObj = withStableTiebreaker(req.sort);
    const filterObj = req.filter || {};

    const filter = { ...filterObj };
    const [total, products] = await Promise.all([
      Product.countDocuments(filter),
      Product.find(filter)
        .populate('seller', 'firstName lastName email')
        .populate('category', 'name nameEn')
        .sort(sortObj)
        .skip(skip).limit(limit).lean(),
    ]);

    res.status(200).json(formatPaginationResponse(products.map(toClientProduct), total, req.pagination));
  } catch (error) { next(error); }
};

export const getSellerProducts = async (req, res, next) => {
  try {
    const { page, limit, skip } = req.pagination;
    const sortObj = withStableTiebreaker(req.sort);
    const filterObj = req.filter || {};

    const filter = { seller: req.user._id, status: { $ne: 'deleted' }, ...filterObj };
    const [total, products] = await Promise.all([
      Product.countDocuments(filter),
      Product.find(filter)
        .populate('category', 'name nameEn')
        .sort(sortObj)
        .skip(skip).limit(limit).lean(),
    ]);

    res.status(200).json(formatPaginationResponse(products.map(toClientProduct), total, req.pagination));
  } catch (error) { next(error); }
};

export const getProductById = async (req, res, next) => {
  try {
    const { productId } = req.params;
    if (!isValidObjectId(productId)) throw new createError("معرف المنتج غير صالح", 400);

    const product = await Product.findById(productId)
      .populate('seller', 'firstName lastName email vendorProfile.storeName')
      .populate('category', '_id name nameEn description descriptionEn videoUrl').lean();

    if (!product || product.status === 'deleted') throw new createError("المنتج غير موجود", 404);

    const scope = storeScope(req);
    if (scope && product.store !== scope) throw new createError("المنتج غير موجود", 404);

    // The rating next to the price and the reviews block must show the same figure, so the
    // rating is computed from the published reviews. Products with no published review keep
    // the stored field, so nothing that relied on it breaks.
    try {
      const [agg] = await Review.aggregate([
        { $match: { product: new mongoose.Types.ObjectId(productId), status: 'approved' } },
        { $group: { _id: null, count: { $sum: 1 }, average: { $avg: '$rating' } } },
      ]);
      if (agg && agg.count > 0) {
        product.ratings = {
          ...(product.ratings || {}),
          average: Math.round(agg.average * 10) / 10,
          count: agg.count,
        };
      }
    } catch (err) {
      console.error('Review rating aggregate failed:', err.message);
    }

    res.status(200).json({ success: true, product: toClientProduct(product) });
  } catch (error) { next(error); }
};

export const getFeaturedProducts = async (req, res, next) => {
  try {
    const filter = { isApproved: true, isFeatured: true, status: 'available' };
    const scope = storeScope(req);
    if (scope) filter.store = scope;
    const products = await Product.find(filter)
      .populate('seller', 'firstName lastName')
      .populate('category', 'name nameEn')
      .sort({ isFeatured: -1, createdAt: -1 })
      .limit(12)
      .lean();

    res.status(200).json({ success: true, data: products.map(toClientProduct) });
  } catch (error) { next(error); }
};

export const getNewArrivals = async (req, res, next) => {
  try {
    const filter = { isApproved: true, status: 'available' };
    const scope = storeScope(req);
    if (scope) filter.store = scope;
    const products = await Product.find(filter)
      .populate('seller', 'firstName lastName')
      .populate('category', 'name nameEn')
      .sort({ createdAt: -1 })
      .limit(12)
      .lean();

    res.status(200).json({ success: true, data: products.map(toClientProduct) });
  } catch (error) { next(error); }
};

export const getProductsByCategory = async (req, res, next) => {
  try {
    console.log("getProductsByCategory called with params:", req.params);

    const { categoryId } = req.params;

    if (!isValidObjectId(categoryId)) {
      throw new createError("معرف القسم غير صالح", 400);
    }

    const { page, limit, skip } = req.pagination;
    const sortObj = withStableTiebreaker(req.sort);
    const filterObj = req.filter || {};

    const filter = {
      isApproved: true,
      status: "available",
      category: categoryId,
    };

    // Price filter
    if (
      filterObj.minPrice !== undefined ||
      filterObj.maxPrice !== undefined
    ) {
      filter.price = {};

      if (filterObj.minPrice !== undefined) {
        filter.price.$gte = Number(filterObj.minPrice);
      }

      if (filterObj.maxPrice !== undefined) {
        filter.price.$lte = Number(filterObj.maxPrice);
      }
    }

    // Other filters
    Object.keys(filterObj).forEach((key) => {
      if (key !== "minPrice" && key !== "maxPrice") {
        filter[key] = filterObj[key];
      }
    });

    console.log("Filter constructed:", filter);

    const scope = storeScope(req);
    if (scope) filter.store = scope;

    const [total, products] = await Promise.all([
      Product.countDocuments(filter),

      Product.find(filter)
        .sort(sortObj)
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    console.log("Total products:", total);
    console.log("Products:", products.length);

    res.status(200).json(
      formatPaginationResponse(
        products.map(toClientProduct),
        total,
        req.pagination
      )
    );
  } catch (error) {
    next(error);
  }
};
// Admin editor must also be able to load a soft-deleted product for restoration.
export const getProductForAdminEdit = async (req, res, next) => {
  try {
    if (!isValidObjectId(req.params.id)) throw new createError('معرف المنتج غير صالح', 400);
    const product = await Product.findById(req.params.id)
      .populate('seller', 'firstName lastName vendorProfile.storeName')
      .populate('category', '_id name').lean();
    if (!product) throw new createError('المنتج غير موجود', 404);
    res.json({ success: true, product: toClientProduct(product) });
  } catch (error) { next(error); }
};
 
