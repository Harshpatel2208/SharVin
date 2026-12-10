import { useI18n } from '../../i18n/I18nContext';
import { ReactNode, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, BarChart3, BookOpen, Boxes, Download, IndianRupee } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useRole } from '../../context/RoleContext';
import { reportsService } from './reportsService';
import { EARLY_ACCESS_UNLOCK_ALL, UpgradeRequiredBanner } from '../subscriptions/UpgradeRequiredBanner';
import { UpgradeRequiredError } from '../subscriptions/subscriptionService';
import { BillMode, KhataAndTeam, Overview, Perspective, ProfitSales, ReportQuery, ReportRange, StockHealth } from './types';

const tabs = ['Profit & Sales', 'Dead Stock & Expiry', 'Khata Aging & Team', '1-Tap CA Pack'] as const;
type Tab = typeof tabs[number];
const input = 'mt-1 min-h-12 w-full rounded-xl border border-slate-300 bg-white px-3 text-base text-slate-900';
const action = 'inline-flex min-h-12 items-center justify-center gap-2 rounded-xl px-4 text-base font-semibold transition-colors disabled:opacity-55';
const link = action + ' border border-blue-200 bg-white text-blue-800 hover:bg-blue-50';
const surface = 'rounded-2xl border border-slate-200 bg-white p-5 shadow-sm';
const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 });
const money = (value: number) => inr.format(value);
const humanize = (value: string) => value.replaceAll('_', ' ');
const today = () => new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Asia/Kolkata' })
  .formatToParts().filter((part) => ['year', 'month', 'day'].includes(part.type)).map((part) => part.value).join('-');
const monthDates = (month: string) => {
  const [year, value] = month.split('-').map(Number);
  return { from: month + '-01', to: new Date(Date.UTC(year, value, 0)).toISOString().slice(0, 10) };
};

function ChoiceGroup<T extends string>({ label, choices, value, onChange }: {
  label: string; choices: ReadonlyArray<readonly [T, string]>; value: T; onChange: (value: T) => void;
}) {
  return <fieldset>
    <legend className="mb-2 font-semibold text-slate-800">{label}</legend>
    <div className="flex flex-wrap gap-2">
      {choices.map(([id, name]) => <button key={id} type="button" aria-pressed={value === id} onClick={() => onChange(id)}
        className={action + (value === id ? ' bg-blue-700 text-white' : ' border border-slate-300 bg-white text-slate-800 hover:bg-slate-100')}>
        {name}
      </button>)}
    </div>
  </fieldset>;
}

function Dates({ from, to, setFrom, setTo }: { from: string; to: string; setFrom: (value: string) => void; setTo: (value: string) => void }) {
  return <div className="grid max-w-lg gap-3 sm:grid-cols-2">
    <label>From<input type="date" className={input} value={from} onChange={(event) => setFrom(event.target.value)} /></label>
    <label>To<input type="date" className={input} value={to} onChange={(event) => setTo(event.target.value)} /></label>
  </div>;
}

function Table({ title, headers, rows, empty }: { title: string; headers: string[]; rows: Array<{ key: string; cells: ReactNode[] }>; empty: string }) {
  return <section className={surface}>
    <h2 className="mb-4 text-xl font-bold">{title}</h2>
    {rows.length ? <div className="overflow-x-auto">
      <table className="w-full min-w-max text-left text-base">
        <thead className="bg-slate-100 text-slate-800">
          <tr>{headers.map((heading) => <th scope="col" className="px-3 py-3 font-semibold" key={heading}>{heading}</th>)}</tr>
        </thead>
        <tbody>{rows.map((row) => <tr key={row.key} className="border-b border-slate-200 last:border-0">
          {row.cells.map((value, index) => index === 0
            ? <th scope="row" className="max-w-64 px-3 py-3 font-semibold" key={index}>{value}</th>
            : <td className="px-3 py-3 tabular-nums" key={index}>{value}</td>)}
        </tr>)}</tbody>
      </table>
    </div> : <p className="text-slate-600">{empty}</p>}
  </section>;
}

function Cards({ data }: { data: Overview }) {
  const { t } = useI18n();
  const overdue = data.khata.totalOverdueReceivable + data.khata.totalOverduePayable;
  return <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
    <section className={surface}>
      <h2 className="flex items-center gap-2 font-bold"><IndianRupee className="h-5 w-5 text-blue-700" aria-hidden="true" /> {t('Sales')}</h2>
      <strong className="my-2 block break-words text-2xl tabular-nums">{money(data.sales.netAmount)}</strong>
      <p className="text-slate-600">{data.sales.billCount} bills · {data.sales.gstBillCount} GST</p>
    </section>
    <section className={surface}>
      <h2 className="flex items-center gap-2 font-bold"><BarChart3 className="h-5 w-5 text-emerald-700" aria-hidden="true" /> {t('Real Net Profit')}</h2>
      <strong className={`my-2 block break-words text-2xl tabular-nums ${data.netProfit.netProfit < 0 ? 'text-rose-800' : 'text-emerald-800'}`}>
        {money(data.netProfit.netProfit)}
      </strong>
      <p className="text-slate-600">{data.netProfit.marginPct}% margin · before expenses</p>
      {data.netProfit.missingCostLinesCount > 0 && <p className="mt-3 rounded-lg bg-amber-50 p-2 text-amber-950">
        Cost missing on {data.netProfit.missingCostLinesCount} lines. Profit may be overstated.
      </p>}
    </section>
    <section className={surface}>
      <h2 className="flex items-center gap-2 font-bold"><BookOpen className="h-5 w-5 text-blue-700" aria-hidden="true" /> {t('Khata Balance')}</h2>
      <p className="mt-2">To receive <strong className="tabular-nums">{money(data.khata.totalReceivable)}</strong></p>
      <p className="mt-1">To pay <strong className="tabular-nums">{money(data.khata.totalPayable)}</strong></p>
      {!!overdue && <p className="mt-3 rounded-lg bg-rose-50 p-2 font-semibold text-rose-800">{money(overdue)} overdue</p>}
    </section>
    <section className={surface}>
      <h2 className="flex items-center gap-2 font-bold"><Boxes className="h-5 w-5 text-amber-800" aria-hidden="true" /> {t('Stock Risk')}</h2>
      <p className="mt-2">Expiry risk <strong className="tabular-nums">{money(data.stockRisk.expiringSoonValue)}</strong></p>
      <p className="mt-1">Dead stock <strong className="tabular-nums">{money(data.stockRisk.deadStockValue)}</strong></p>
      <p className="mt-2 text-slate-600">{data.stockRisk.lowStockCount} low-stock products</p>
    </section>
  </div>;
}

function ProfitTab({ data, selling }: { data: ProfitSales; selling: boolean }) {
  const { t } = useI18n();
  const peak = Math.max(1, ...data.dailyTrend.map((day) => Math.max(day.revenue, day.cost)));
  return <div className="space-y-4">
    <section className={surface}>
      <h2 className="text-xl font-bold">{t('Daily Sales and Stock Cost')}</h2>
      <p className="mb-4 mt-1 text-slate-600">Sales before tax</p>
      {data.dailyTrend.length === 0 ? <p>No sales in this period.</p> :
        <ul className="max-h-[34rem] space-y-3 overflow-auto">
          {data.dailyTrend.map((day) => <li key={day.date} className="grid gap-2 rounded-xl bg-slate-50 p-3 sm:grid-cols-[8rem_1fr_9rem] sm:items-center">
            <time dateTime={day.date} className="font-semibold">{day.date}</time>
            <div className="space-y-2" aria-label={`Revenue ${money(day.revenue)}. Cost ${money(day.cost)}.`}>
              {[['Sales', day.revenue, 'bg-blue-700'], ['Cost', day.cost, 'bg-slate-600']].map(([label, value, tone]) =>
                <div key={label} className="grid grid-cols-[3rem_1fr_auto] items-center gap-2">
                  <span>{label}</span><span className="h-2.5 rounded-full bg-slate-200">
                    <span className={`block h-full rounded-full ${tone}`} style={{ width: `${Math.max(0, Number(value) * 100 / peak)}%` }} />
                  </span><span className="tabular-nums">{money(Number(value))}</span>
                </div>)}
            </div>
            <strong className={`tabular-nums sm:text-right ${day.netProfit < 0 ? 'text-rose-800' : 'text-emerald-800'}`}>{money(day.netProfit)}</strong>
          </li>)}
        </ul>}
    </section>
    <section className={surface}>
      <h2 className="mb-2 text-xl font-bold">{selling ? 'Verified Collections' : 'Payment Modes'}</h2>
      {data.paymentBreakdown.length ? <ul className="flex flex-wrap gap-2">
        {data.paymentBreakdown.map((row) => <li key={row.method} className="rounded-xl bg-blue-50 px-3 py-2 capitalize text-blue-950">
          {humanize(row.method)} · <strong>{money(row.amount)}</strong> · {row.count}
        </li>)}
      </ul> : <p className="text-slate-600">No recorded payments in this view.</p>}
    </section>
    <Table title="Top Profitable Products" headers={['Product', 'Pieces', 'Sales before tax', 'Cost', 'Net profit', 'Margin']} empty="Product rankings appear after the first sale."
      rows={data.topProducts.map((row) => ({ key: row.productId, cells: [row.productName, row.baseUnitsSold, money(row.revenue),
        money(row.cost), money(row.netProfit), `${row.marginPct}%`] }))} />
  </div>;
}

function StockTab({ data, allowReturn }: { data: StockHealth; allowReturn: boolean }) {
  const { t } = useI18n();
  return <div className="space-y-4">
    <Table title="Expiry Watch" headers={['Product', 'Batch', 'Expiry', 'Base pieces', 'Cost value', 'Returns']} empty="No active batches expire in the next 60 days."
      rows={data.expiringBatches.map((item) => ({ key: item.id, cells: [
        item.productName, item.batchNumber,
        <span className={`rounded-md px-2 py-1 font-semibold ${item.daysLeft <= 15 ? 'bg-rose-50 text-rose-800' :
          item.daysLeft <= 30 ? 'bg-amber-50 text-amber-950' : 'bg-slate-100 text-slate-900'}`}>
          {item.bucket === 'EXPIRED' ? 'Expired' : `${item.daysLeft} days`} · {item.expiryDate}</span>,
        item.remainingBaseQty, money(item.costValue),
        allowReturn && item.daysLeft <= 30
          ? <Link className={link} to={`/returns?productId=${encodeURIComponent(item.productId)}&batchId=${encodeURIComponent(item.id)}`}>{t('Move to Return Bucket')}</Link>
          : '—',
      ] }))} />
    <Table title="Dead Stock" headers={['Product', 'Pieces in stock', 'Days without movement', 'Blocked capital']} empty="No stocked items have been idle for 30 days."
      rows={data.deadStockItems.map((item) => ({ key: item.productId,
        cells: [item.productName, item.stockBaseQty, item.daysSinceMovement, money(item.blockedCapitalValue)] }))} />
  </div>;
}

function KhataTab({ data, selling }: { data: KhataAndTeam; selling: boolean }) {
  return <div className="space-y-4">
    <Table title="Khata Aging" headers={['Partner', '0–15d', '16–30d', '31–60d', '60+d', 'Overdue', 'Khata']} empty="No active Khata accounts."
      rows={data.khataAging.map((row) => ({ key: row.connectionId, cells: [row.partnerName, money(row.bucket0to15), money(row.bucket16to30),
        money(row.bucket31to60), money(row.bucketOver60), <span className={row.overdueAmount > 0 ? 'font-semibold text-rose-800' : undefined}>{money(row.overdueAmount)}</span>,
        <Link className={link} to={`/ledger?partnerId=${encodeURIComponent(row.connectionId)}`}>Open Khata</Link>] }))} />
    <Table title={selling ? 'Salesman Performance' : 'Counter Team'} empty="No staff accounts have been added."
      headers={selling ? ['Name', 'Role', 'Status', 'Retailers onboarded', 'Collections', 'Amount collected', 'Orders handled'] : ['Name', 'Role', 'Status', 'Counter']}
      rows={data.salesmanPerformance.map((row) => ({ key: row.id, cells: [row.fullName, humanize(row.roleName), row.isActive ? 'Active' : 'Inactive',
        ...(selling ? [row.onboardedRetailersCount ?? 0, row.collectionsCount ?? 0, money(row.collectionsAmount ?? 0), row.ordersHandledCount ?? 0] :
          [row.counterName ?? '—'])] }))} />
  </div>;
}

function ExportTab({ perspective }: { perspective: Perspective }) {
  const { t } = useI18n();
  const [mode, setMode] = useState<'month' | 'custom'>('month');
  const [month, setMonth] = useState(() => today().slice(0, 7));
  const [from, setFrom] = useState(() => today().slice(0, 7) + '-01');
  const [to, setTo] = useState(today);
  const [billMode, setBillMode] = useState<'gst_only' | 'all'>('gst_only');
  const [format, setFormat] = useState<'xlsx' | 'pdf'>();
  const [error, setError] = useState('');
  const [upgrade, setUpgrade] = useState<UpgradeRequiredError>();
  const [notice, setNotice] = useState('');
  const valid = mode === 'month' ? Boolean(month) : Boolean(from && to && from <= to);
  const download = async (selected: 'xlsx' | 'pdf') => {
    if (format || !valid) return;
    setFormat(selected); setError(''); setUpgrade(undefined); setNotice('');
    try {
      await reportsService.download({ billMode, perspective, ...(mode === 'month' ? monthDates(month) : { from, to }) }, selected);
      setNotice(`${selected === 'xlsx' ? 'Excel' : 'PDF'} download started.`);
    } catch (failure) {
      if (!EARLY_ACCESS_UNLOCK_ALL && failure instanceof UpgradeRequiredError) setUpgrade(failure);
      else setError(failure instanceof Error ? failure.message : 'Download failed.');
    }
    finally { setFormat(undefined); }
  };
  return <section className={surface + ' max-w-3xl space-y-5'}>
    <h2 className="text-xl font-bold">{t('Download Your CA Pack')}</h2>
    <ChoiceGroup label="Export period" choices={ [['month', 'Month'], ['custom', 'Date Range']] } value={mode} onChange={setMode} />
    {mode === 'month' ? <label className="block max-w-xs">Month<input className={input} type="month" value={month}
      onChange={(event) => setMonth(event.target.value)} /></label> : <Dates from={from} to={to} setFrom={setFrom} setTo={setTo} />}
    <ChoiceGroup label="Include bills" choices={ [['gst_only', 'GST Only (for CA Filing)'], ['all', 'All Bills (Complete Register)']] } value={billMode} onChange={setBillMode} />
    {!valid && <p role="alert" className="text-rose-800">Choose a valid export period.</p>}
    {error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-rose-800">{error}</p>}
    {upgrade && <UpgradeRequiredBanner message={upgrade.message} details={upgrade.details} />}
    {notice && <p role="status" className="text-emerald-800">{notice}</p>}
    <div className="flex flex-wrap gap-3">
      <button type="button" className={action + ' bg-blue-700 text-white hover:bg-blue-800'} disabled={!!format || !valid} onClick={() => void download('xlsx')}>
        <Download className="h-5 w-5" aria-hidden="true" /> {format === 'xlsx' ? t('Preparing Excel…') : t('Download CA Excel (.xlsx)')}
      </button>
      <button type="button" className={link} disabled={!!format || !valid} onClick={() => void download('pdf')}>
        <Download className="h-5 w-5" aria-hidden="true" /> {format === 'pdf' ? t('Preparing PDF…') : t('Download Summary PDF (.pdf)')}
      </button>
    </div>
  </section>;
}

type ReportPanel = { tab: 'Profit & Sales'; value: ProfitSales } | { tab: 'Dead Stock & Expiry'; value: StockHealth } | { tab: 'Khata Aging & Team'; value: KhataAndTeam };

export function ReportsDashboardView() {
  const { t } = useI18n();
  const { role, user, hasPermission } = useRole();
  const [tab, setTab] = useState<Tab>('Profit & Sales');
  const [range, setRange] = useState<ReportRange>('month');
  const [billMode, setBillMode] = useState<BillMode>('all');
  const [chosen, setChosen] = useState<Perspective>();
  const [from, setFrom] = useState(() => today().slice(0, 7) + '-01');
  const [to, setTo] = useState(today);
  const [overview, setOverview] = useState<Overview>();
  const [panel, setPanel] = useState<ReportPanel>();
  const [overviewError, setOverviewError] = useState('');
  const [panelError, setPanelError] = useState('');
  const [panelUpgrade, setPanelUpgrade] = useState<UpgradeRequiredError>();
  const [revision, setRevision] = useState(0);
  const perspective = chosen ?? (role === 'wholesaler' ? 'selling' : 'retail');
  const valid = range !== 'custom' || Boolean(from && to && from <= to);
  const query = useMemo<ReportQuery>(() => ({ range, perspective, billMode, ...(range === 'custom' && { from, to }) }),
    [range, perspective, billMode, from, to]);

  useEffect(() => {
    const controller = new AbortController();
    setOverview(undefined); setOverviewError('');
    if (valid) reportsService.overview(query, controller.signal).then((data) => {
      if (!controller.signal.aborted) setOverview(data);
    }).catch((error: Error) => { if (!controller.signal.aborted) setOverviewError(error.message); });
    return () => controller.abort();
  }, [query, valid, revision]);

  useEffect(() => {
    const controller = new AbortController();
    setPanel(undefined); setPanelError(''); setPanelUpgrade(undefined);
    const fail = (error: Error) => {
      if (controller.signal.aborted) return;
      if (!EARLY_ACCESS_UNLOCK_ALL && error instanceof UpgradeRequiredError) setPanelUpgrade(error);
      else setPanelError(error.message);
    };
    if (valid && tab === 'Profit & Sales') reportsService.profitSales(query, controller.signal)
      .then((value) => { if (!controller.signal.aborted) setPanel({ tab, value }); }).catch(fail);
    if (valid && tab === 'Dead Stock & Expiry') reportsService.stockHealth(query, controller.signal)
      .then((value) => { if (!controller.signal.aborted) setPanel({ tab, value }); }).catch(fail);
    if (valid && tab === 'Khata Aging & Team') reportsService.khataAndTeam(query, controller.signal)
      .then((value) => { if (!controller.signal.aborted) setPanel({ tab, value }); }).catch(fail);
    return () => controller.abort();
  }, [query, tab, valid, revision]);

  const failures = [...new Set([overviewError, panelError].filter(Boolean))];
  const canMoveStock = perspective === 'retail' && user?.canBuy &&
    (hasPermission('inventory.read') || hasPermission('delivery.read')) &&
    (hasPermission('inventory.manage') || hasPermission('delivery.manage'));
  return <main className="space-y-5 rounded-2xl bg-[#FAFAFA] text-base text-slate-900">
    <h1 className="text-3xl font-bold tracking-tight">{t('Aaj No Hisab')}</h1>
    <div className={surface + ' flex flex-wrap items-start gap-x-8 gap-y-4'}>
      <ChoiceGroup label="Sales period" choices={ [['today', 'Today'], ['7d', '7 Days'], ['30d', '30 Days'], ['month', 'This Month'], ['custom', 'Custom']] }
        value={range} onChange={setRange} />
      <ChoiceGroup label="Bill type" choices={ [['all', 'All Bills'], ['gst_only', 'GST Only'], ['non_gst', 'Non-GST']] }
        value={billMode} onChange={setBillMode} />
      {user?.canBuy && user.canSell && <ChoiceGroup label="Business view" choices={ [['selling', 'Selling'], ['retail', 'Retail']] }
        value={perspective} onChange={setChosen} />}
      {range === 'custom' && <div className="w-full"><Dates from={from} to={to} setFrom={setFrom} setTo={setTo} /></div>}
    </div>
    {!valid && <p role="alert" className="text-rose-800">Choose a valid start and end date.</p>}
    {failures.length > 0 && <section role="alert" className="rounded-xl bg-rose-50 p-4 text-rose-900">
      {failures.map((message) => <p key={message} className="flex gap-2"><AlertTriangle aria-hidden="true" className="h-5 w-5 shrink-0" />{message}</p>)}
      <button type="button" className={link + ' mt-2'} onClick={() => setRevision((value) => value + 1)}>{t('Try again')}</button>
    </section>}
    {overview ? <Cards data={overview} /> : valid && !overviewError && <p role="status">{t('Loading report totals…')}</p>}
    <nav aria-label={t('Reports sections')} className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
      {tabs.map((item) => <button type="button" key={item} aria-current={tab === item ? 'page' : undefined}
        onClick={() => setTab(item)} className={action + (tab === item ? ' bg-blue-700 text-white' : ' border border-slate-300 bg-white text-slate-900')}>
        {t(item)}
      </button>)}
    </nav>
    {tab === '1-Tap CA Pack' ? <ExportTab perspective={perspective} /> : panelUpgrade
      ? <UpgradeRequiredBanner message={panelUpgrade.message} details={panelUpgrade.details} /> : valid && panel?.tab === tab
      ? panel.tab === 'Profit & Sales' ? <ProfitTab data={panel.value} selling={perspective === 'selling'} />
        : panel.tab === 'Dead Stock & Expiry' ? <StockTab data={panel.value} allowReturn={Boolean(canMoveStock)} />
          : <KhataTab data={panel.value} selling={perspective === 'selling'} />
      : valid && !panelError && <p role="status">Loading {tab.toLowerCase()}…</p>}
  </main>;
}
