import { Request, Response, NextFunction } from 'express';

export function errorHandler(err: Error, _req: Request, res: Response, _next: NextFunction) {
  console.error('❌ Server Error:', err);

  const statusCode = (err as any).statusCode || 500;
  const message = err.message || '服务器内部错误';

  res.status(statusCode).json({
    error: message,
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack }),
  });
}

// 404 处理
export function notFoundHandler(_req: Request, res: Response) {
  res.status(404).json({ error: '请求的资源不存在' });
}
