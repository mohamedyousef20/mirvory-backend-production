// routes/guestReturn.routes.js
import express from 'express';
import rateLimit from 'express-rate-limit';
import { createGuestReturnRequest } from '../controllers/guestReturn.controller.js';

const router = express.Router();

// A guest has no session, so keep this public but tight: 10 return requests per hour per IP.
const guestReturnLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  message: { success: false, message: 'تجاوزت الحد المسموح به من الطلبات. حاول مرة أخرى بعد ساعة.' },
  standardHeaders: true,
  legacyHeaders: false,
});

router.post('/', guestReturnLimiter, createGuestReturnRequest);

export default router;
