export type ReportRange = 'today' | '7d' | '30d' | 'month' | 'custom';
export type BillMode = 'all' | 'gst_only' | 'non_gst';
export type Perspective = 'retail' | 'selling';
export type ReportQuery = { range?: ReportRange; billMode: BillMode; perspective?: Perspective; from?: string; to?: string };
export type Overview = {
  sales: { netAmount: number; totalAmount: number; taxAmount: number; discountAmount: number; billCount: number; gstBillCount: number; nonGstBillCount: number };
  netProfit: { totalRevenueExTax: number; totalCost: number; netProfit: number; marginPct: number; missingCostLinesCount: number };
  khata: { totalReceivable: number; receivablePartners: number; totalPayable: number; payablePartners: number; totalOverdueReceivable: number; totalOverduePayable: number };
  stockRisk: { lowStockCount: number; expiringSoonCount: number; expiringSoonValue: number; deadStockCount: number; deadStockValue: number };
};
export type ProfitSales = {
  dailyTrend: Array<{ date: string; revenue: number; cost: number; netProfit: number; billCount: number }>;
  topProducts: Array<{ productId: string; productName: string; baseUnitsSold: number; revenue: number; cost: number; netProfit: number; marginPct: number }>;
  paymentBreakdown: Array<{ method: string; amount: number; count: number }>;
  billModeSplit: { gstRevenue: number; gstCount: number; nonGstRevenue: number; nonGstCount: number };
};
export type StockHealth = {
  expiringBatches: Array<{ id: string; productId: string; productName: string; batchNumber: string; expiryDate: string;
    bucket: 'EXPIRED' | 'CRITICAL_15D' | 'WARNING_30D' | 'WATCH_60D'; daysLeft: number; remainingBaseQty: number; costValue: number; mrp: number | null }>;
  deadStockItems: Array<{ productId: string; productName: string; stockBaseQty: number; blockedCapitalValue: number; lastSoldAt: string | null; daysSinceMovement: number }>;
};
export type KhataAndTeam = {
  khataAging: Array<{ partnerId: string; connectionId: string; partnerName: string; partnerPhone: string | null; currentBalance: number;
    creditLimit: number; paymentTermDays: number; overduePolicy: string; overdueAmount: number;
    bucket0to15: number; bucket16to30: number; bucket31to60: number; bucketOver60: number }>;
  salesmanPerformance: Array<{ id: string; fullName: string; roleName: string; isActive: boolean; counterName?: string | null;
    onboardedRetailersCount?: number; collectionsCount?: number; collectionsAmount?: number; ordersHandledCount?: number }>;
};
