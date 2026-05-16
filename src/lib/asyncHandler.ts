import type { NextFunction, Request, RequestHandler, Response } from "express";

/**
 * Wrap an async Express handler so rejections are forwarded to the error
 * middleware instead of becoming uncaught promise rejections (which crash
 * Node ≥ 16). Drop-in replacement for the inline `async (req, res) => {…}`.
 */
export function ah(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
