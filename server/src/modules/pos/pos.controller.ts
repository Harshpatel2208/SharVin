import { Request, Response, NextFunction } from 'express';
import { AppError } from '../../utils/app-error';
import { PosService } from './pos.service';
import { upsertProductSchema, createSaleSchema, updateStockSchema } from './pos.validation';
import { AuthenticatedRequest } from '../../types/auth.types';

export class PosController {
  static async getProducts(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const retailerId = req.user?.tenantId;
      if (!retailerId) {
        res.status(401).json({ success: false, data: null, error: 'Unauthorized' });
        return;
      }

      const query = typeof req.query.search === 'string' ? req.query.search
        : typeof req.query.q === 'string' ? req.query.q : undefined;
      const products = await PosService.searchProducts(retailerId, query);

      res.status(200).json({
        success: true,
        data: products,
        total: products.length,
        error: null,
      });
    } catch (error: any) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      res.status(500).json({
        success: false,
        data: null,
        error: error.message || 'Failed to search products',
      });
    }
  }

  static async upsertProduct(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const retailerId = req.user?.tenantId;
      if (!retailerId) {
        res.status(401).json({ success: false, data: null, error: 'Unauthorized' });
        return;
      }

      const validation = upsertProductSchema.safeParse(req.body);
      if (!validation.success) {
        res.status(400).json({
          success: false,
          data: null,
          error: validation.error.issues.map((i) => i.message).join(', '),
        });
        return;
      }

      const product = await PosService.upsertProduct(retailerId, validation.data);
      res.status(201).json({
        success: true,
        data: product,
        error: null,
      });
    } catch (error: any) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      res.status(400).json({
        success: false,
        data: null,
        error: error.message || 'Failed to save product',
      });
    }
  }

  static async updateStock(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    const retailerId = req.user?.tenantId;
    if (!retailerId) {
      res.status(401).json({ success: false, error: 'Unauthorized' });
      return;
    }

    const validation = updateStockSchema.safeParse(req.body);
    if (!validation.success) {
      res.status(400).json({ success: false, error: 'Enter valid stock, prices, and threshold.' });
      return;
    }

    try {
      const result = await PosService.updateStock(retailerId, String(req.params.productId), validation.data);
      res.json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  static async recordSale(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const retailerId = req.user?.tenantId;
      if (!retailerId) {
        res.status(401).json({ success: false, data: null, error: 'Unauthorized' });
        return;
      }

      const validation = createSaleSchema.safeParse(req.body);
      if (!validation.success) {
        res.status(400).json({
          success: false,
          data: null,
          error: validation.error.issues.map((i) => i.message).join(', '),
        });
        return;
      }

      const receipt = await PosService.recordSale(retailerId, validation.data);
      res.status(201).json({
        success: true,
        data: receipt,
        error: null,
      });
    } catch (error) {
      next(error);
    }
  }

  static async getPublicBill(req: Request, res: Response, next: NextFunction): Promise<void> {
    res.set('Cache-Control', 'private, no-store');
    res.set('Referrer-Policy', 'no-referrer');
    try {
      const billToken = String(req.params.billToken || '');
      const bill = await PosService.getPublicRetailBill(billToken);
      res.status(200).json({
        success: true,
        data: bill,
        error: null,
      });
    } catch (error) {
      next(error);
    }
  }
}
