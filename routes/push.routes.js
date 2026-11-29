import express from "express";
import { getVapidKey, subscribe, unsubscribe, status, sendTest } from "../controllers/push.controller.js";
import { isAdmin, protect } from "../middlewares/auth.js";

const router = express.Router();

router.get("/vapid-public-key", getVapidKey);
router.post("/subscribe", protect, isAdmin, subscribe);
router.post("/unsubscribe", protect, isAdmin, unsubscribe);
router.get("/status", protect, isAdmin, status);
router.post("/test", protect, isAdmin, sendTest);

export default router;
