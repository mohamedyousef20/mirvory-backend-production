import express from 'express';
import rateLimit from 'express-rate-limit';
import { protect, isAdmin } from '../middlewares/auth.js';
import {
  createReview,
  getProductReviews,
  listReviews,
  pendingReviewCount,
  updateReviewStatus,
  deleteReview,
} from '../controllers/review.controller.js';

const router = express.Router();

// A visitor can leave a handful of reviews an hour across the whole shop, no more.
const reviewWriteLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  message: { message: 'عدد التقييمات كبير في وقت قصير، جرب بعد شوية.' },
  standardHeaders: true,
  legacyHeaders: false,
});

router.get('/product/:productId', getProductReviews);
router.post('/', reviewWriteLimiter, createReview);

router.get('/', protect, isAdmin, listReviews);
router.get('/pending-count', protect, isAdmin, pendingReviewCount);
router.patch('/:id', protect, isAdmin, updateReviewStatus);
router.delete('/:id', protect, isAdmin, deleteReview);

export default router;
