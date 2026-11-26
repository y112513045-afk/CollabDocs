import rateLimit from 'express-rate-limit';

// 全局速率限制：500 请求/分钟/IP（测试模式宽松）
export const globalRateLimit = rateLimit({
  windowMs: 60 * 1000,
  max: 500,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: '请求过于频繁，请稍后再试' },
});

// 认证接口（登录/注册）：防止暴力破解与批量注册
// 生产环境 15 分钟内最多 60 次，开发环境放宽便于联调
const authWindowMs = 15 * 60 * 1000;
const authMax = process.env.NODE_ENV === 'production' ? 60 : 2000;
export const loginRateLimit = rateLimit({
  windowMs: authWindowMs,
  max: authMax,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: '尝试过于频繁，请稍后再试' },
});

// 文件上传限制：50 次/分钟/IP
export const uploadRateLimit = rateLimit({
  windowMs: 60 * 1000,
  max: 50,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: '上传请求过于频繁，请稍后再试' },
});
