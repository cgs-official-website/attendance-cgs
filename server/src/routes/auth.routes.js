import express from "express";
import { login, register, registerWorkspace, getMe, forgotPassword, confirmResetPassword, verifyOtp, resendOtp, logout } from "../controllers/authController.js";
import { authenticateToken } from "../middlewares/auth.js";
import { authRateLimiter, passwordResetRateLimiter } from "../middlewares/rateLimiter.js";

const router = express.Router();

router.post("/login", authRateLimiter, login);
router.post("/logout", authenticateToken, logout);
router.post("/verify-otp", authRateLimiter, verifyOtp);
router.post("/resend-otp", authRateLimiter, resendOtp);
router.post("/register", authRateLimiter, register);
router.post("/register-workspace", authRateLimiter, registerWorkspace);
router.post("/reset-password", passwordResetRateLimiter, forgotPassword);
router.post("/forgot-password", passwordResetRateLimiter, forgotPassword);
router.post("/confirm-reset-password", passwordResetRateLimiter, confirmResetPassword);
router.get("/me", authenticateToken, getMe);

export default router;

