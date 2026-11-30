import type { RequestHandler } from 'express';
import { StationMutationConflictError, stationMutationGuard } from '../stations/lifecycle.js';

export function withStationMutation(handler: RequestHandler): RequestHandler {
  return async (req, res, next) => {
    try {
      await stationMutationGuard.run(() => handler(req, res, next));
    } catch (error) {
      if (!(error instanceof StationMutationConflictError)) throw error;
      res.status(409).json({ ok: false, error: error.message, switching: error.switching });
    }
  };
}
