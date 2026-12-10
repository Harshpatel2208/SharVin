import { KhataAndTeam, Overview, ProfitSales, ReportQuery, StockHealth } from './types';
import { subscriptionApiError } from '../subscriptions/subscriptionService';

function queryString(query: ReportQuery & { format?: 'xlsx' | 'pdf' }) {
  return new URLSearchParams(Object.entries(query).flatMap(([key, value]) => value ? [[key, value]] : [])).toString();
}

async function errorMessage(response: Response) {
  const json = await response.json().catch(() => null);
  return subscriptionApiError(response.status, json?.error, 'SharVin could not load this report.');
}

async function request<T>(path: string, query: ReportQuery, signal: AbortSignal): Promise<T> {
  const response = await fetch(`/api/v1/reports/${path}?${queryString(query)}`, { credentials: 'include', signal });
  if (!response.ok) throw await errorMessage(response);
  return (await response.json()).data as T;
}

export const reportsService = {
  overview: (query: ReportQuery, signal: AbortSignal) => request<Overview>('overview', query, signal),
  profitSales: (query: ReportQuery, signal: AbortSignal) => request<ProfitSales>('profit-sales', query, signal),
  stockHealth: (query: ReportQuery, signal: AbortSignal) => request<StockHealth>('stock-health', query, signal),
  khataAndTeam: (query: ReportQuery, signal: AbortSignal) => request<KhataAndTeam>('khata-and-team', query, signal),
  async download(query: ReportQuery, format: 'xlsx' | 'pdf') {
    const response = await fetch(`/api/v1/reports/ca-pack/export?${queryString({ ...query, format })}`, { credentials: 'include' });
    if (!response.ok) throw await errorMessage(response);
    const name = /filename="([^"]+)"/i.exec(response.headers.get('Content-Disposition') ?? '')?.[1] ?? `SharVin-CA-Pack.${format}`;
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
};
