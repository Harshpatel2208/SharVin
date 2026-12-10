import { NextFunction, Response } from 'express';
import { AuthenticatedRequest } from '../../types/auth.types';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { renderCaPdf, renderCaXlsx } from './ca-pack-export';
import { ReportsService } from './reports.service';
import { exportQuerySchema, reportFilters, reportQuerySchema, ReportFilters } from './reports.validation';

function canReport(user: NonNullable<AuthenticatedRequest['user']>, filters: ReportFilters) {
  if (filters.perspective === 'selling' ? !(user.canSell ?? user.userType === 'wholesaler') :
    !(user.canBuy ?? user.userType === 'retailer')) {
    throw new AppError(AppErrorCode.FORBIDDEN, 'This reporting perspective is unavailable for your business.', 403);
  }
}

function report<T>(run: (tenantId: string, filters: ReportFilters) => Promise<T>) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const user = req.user!;
      const filters = reportFilters(reportQuerySchema.parse(req.query), user.userType);
      canReport(user, filters);
      res.json({ success: true, data: await run(user.tenantId, filters) });
    } catch (error) { next(error); }
  };
}

export const ReportsController = {
  overview: report(ReportsService.overview),
  profitSales: report(ReportsService.profitSales),
  stockHealth: report(ReportsService.stockHealth),
  khataAndTeam: report(ReportsService.khataAndTeam),
  async export(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const user = req.user!;
      const { format, ...query } = exportQuerySchema.parse(req.query);
      const filters = reportFilters(query, user.userType, true);
      canReport(user, filters);
      const pack = await ReportsService.caPack(user.tenantId, filters);
      const xlsx = format === 'xlsx';
      const result = await (xlsx ? renderCaXlsx(pack) : renderCaPdf(pack));
      res.setHeader('Content-Type', xlsx ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="SharVin-${xlsx ? 'CA-Pack' : 'CA-Summary'}-${pack.from}_to_${pack.to}.${format}"`);
      res.send(result);
    } catch (error) { next(error); }
  },
};
