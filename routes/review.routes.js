import express from 'express';
import rateLimit from 'express-rate-limit';
import { protect, isAdmin } from '../middlewares/auth.js';
import {
  createReview,
  createReviewAsAdmin,
  getProductReviews,
  listReviews,
  pendingReviewCount,
  updateReviewStatus,
  deleteReview,
  blockReviewAuthor,
  listBlocks,
  unblock,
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

router.post('/admin', protect, isAdmin, createReviewAsAdmin);
router.get('/', protect, isAdmin, listReviews);
router.get('/pending-count', protect, isAdmin, pendingReviewCount);
router.get('/blocks', protect, isAdmin, listBlocks);
router.delete('/blocks/:id', protect, isAdmin, unblock);
router.patch('/:id', protect, isAdmin, updateReviewStatus);
router.post('/:id/block', protect, isAdmin, blockReviewAuthor);
router.delete('/:id', protect, isAdmin, deleteReview);

export default router;
