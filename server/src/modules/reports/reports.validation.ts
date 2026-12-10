import { UserType } from '@prisma/client';
import { z } from 'zod';

export const dayMs = 86_400_000;
const istOffset = 330 * 60_000;
const date = z.iso.date();
const common = z.object({
  range: z.enum(['today', '7d', '30d', 'month', 'custom']).optional(),
  from: date.optional(), to: date.optional(),
  billMode: z.enum(['all', 'gst_only', 'non_gst']).optional(),
  perspective: z.enum(['selling', 'retail']).optional(),
});
export const reportQuerySchema = common.superRefine(validateDates);
export const exportQuerySchema = common.extend({ format: z.enum(['xlsx', 'pdf']).default('xlsx') }).superRefine(validateDates);

function validateDates(input: z.infer<typeof common>, context: z.RefinementCtx) {
  if ((input.range === 'custom' || input.from || input.to) && (!input.from || !input.to || input.from > input.to)) {
    context.addIssue({ code: 'custom', path: ['from'], message: 'Choose a valid start and end date.' });
  }
}

export const businessDay = (value: Date) => new Date(value.getTime() + istOffset).toISOString().slice(0, 10);
const startOfDay = (value: string) => new Date(`${value}T00:00:00+05:30`);

export function reportFilters(query: z.infer<typeof common>, userType: UserType, exportDefaults = false, now = new Date()) {
  const today = businessDay(now);
  const range = query.range ?? (query.from ? 'custom' : 'month');
  const from = query.from ?? (range === 'month' ? today.slice(0, 7) + '-01' :
    businessDay(new Date(now.getTime() - (range === '7d' ? 6 : range === '30d' ? 29 : 0) * dayMs)));
  const [year, month] = today.split('-').map(Number);
  const monthEnd = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  const to = query.to ?? (range === 'month' ? monthEnd : today);
  return {
    from, to, now, dateRange: { gte: startOfDay(from), lt: new Date(startOfDay(to).getTime() + dayMs) },
    billMode: query.billMode ?? (exportDefaults ? 'gst_only' : 'all'),
    perspective: query.perspective ?? (userType === 'wholesaler' ? 'selling' : 'retail'),
  } as const;
}

export type ReportFilters = ReturnType<typeof reportFilters>;
