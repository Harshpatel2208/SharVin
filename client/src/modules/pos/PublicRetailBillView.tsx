import { useI18n } from '../../i18n/I18nContext';
import { LanguageSwitcher } from '../../components/ui/LanguageSwitcher';
import React, { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import {
  AlertCircle,
  Building2,
  CheckCircle2,
  Clock,
  CreditCard,
  FileText,
  Loader2,
  MapPin,
  MessageCircle,
  Phone,
  Printer,
  ShieldCheck,
} from 'lucide-react';
import { PosService } from './posService';
import { PublicRetailBill } from './types';

export const PublicRetailBillView: React.FC = () => {
  const { t, language } = useI18n();
  const { billToken } = useParams<{ billToken: string }>();
  const [billData, setBillData] = useState<PublicRetailBill | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    let isMounted = true;
    async function fetchBill() {
      if (!billToken) {
        setErrorMessage('Invalid bill link.');
        setIsLoading(false);
        return;
      }
      try {
        setIsLoading(true);
        setErrorMessage(null);
        const data = await PosService.getPublicBill(billToken);
        if (isMounted) setBillData(data);
      } catch (err: any) {
        if (isMounted) setErrorMessage(err.message || 'Bill not found or expired.');
      } finally {
        if (isMounted) setIsLoading(false);
      }
    }
    fetchBill();
    return () => {
      isMounted = false;
    };
  }, [billToken]);

  if (isLoading) {
    return (
      <main className="min-h-screen grid place-items-center bg-slate-50 p-6 font-sans">
        <div className="flex flex-col items-center gap-3 text-slate-600">
          <Loader2 className="h-10 w-10 animate-spin text-blue-600" />
          <p className="text-base font-semibold">{t('Loading your digital bill…')}</p>
        </div>
      </main>
    );
  }

  if (errorMessage || !billData) {
    return (
      <main className="min-h-screen grid place-items-center bg-slate-50 p-6 font-sans">
        <section className="w-full max-w-md rounded-3xl bg-white p-8 text-center shadow-lg border border-slate-100">
          <div className="mb-4 flex justify-end"><LanguageSwitcher /></div>
          <AlertCircle className="mx-auto h-16 w-16 text-rose-500" />
          <h1 className="mt-4 text-2xl font-black text-slate-900">{t('Bill Not Found')}</h1>
          <p className="mt-2 text-sm text-slate-600">
            {errorMessage || 'This bill link could not be verified or is no longer available.'}
          </p>
          <a
            href="/"
            className="mt-6 inline-flex rounded-xl bg-blue-600 px-6 py-3 text-sm font-bold text-white shadow-md active:bg-blue-700"
          >
            {t('Go to SharVin')}
          </a>
        </section>
      </main>
    );
  }

  const { shop, bill } = billData;
  const rawShopPhone = (shop.whatsappNumber || shop.phoneNumber || '').replace(/\D/g, '');
  const cleanShopPhone = rawShopPhone.length === 10 ? `91${rawShopPhone}` : rawShopPhone;
  const whatsappUrl = cleanShopPhone
    ? `https://wa.me/${cleanShopPhone}?text=${encodeURIComponent(
        t("Namaste {shop}, I am contacting you regarding bill {bill}.", { shop: shop.businessName, bill: bill.billNumber })
      )}`
    : null;

  const formattedDate = new Date(bill.saleDate).toLocaleString(`${language}-IN`, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

  return (
    <main className="min-h-screen bg-slate-100 py-8 px-4 font-sans print:bg-white print:p-0">
      <div className="mx-auto mb-4 flex max-w-xl justify-end print:hidden"><LanguageSwitcher /></div>
      <article className="mx-auto max-w-xl overflow-hidden rounded-3xl bg-white shadow-xl border border-slate-200/80 print:max-w-none print:shadow-none print:border-none print:rounded-none">
        {/* Top Header Banner */}
        <div className="bg-slate-900 px-6 py-6 text-white text-center print:bg-slate-900 print:text-white">
          <div className="flex items-center justify-center gap-2">
            <Building2 className="h-6 w-6 text-blue-400" />
            <h1 className="text-2xl font-black tracking-tight">{shop.businessName}</h1>
          </div>
          {shop.address && (
            <p className="mt-1 text-xs text-slate-300 flex items-center justify-center gap-1">
              <MapPin className="h-3.5 w-3.5 inline shrink-0 text-slate-400" />
              <span>{shop.address}</span>
            </p>
          )}
          {shop.phoneNumber && (
            <p className="mt-1 text-xs text-slate-300 flex items-center justify-center gap-1">
              <Phone className="h-3.5 w-3.5 inline shrink-0 text-slate-400" />
              <span>{t('Phone')}: +91 {shop.phoneNumber.slice(-10)}</span>
            </p>
          )}

          <div className="mt-3 inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-bold bg-white/10 text-emerald-300">
            {bill.isGstBill ? (
              <>
                <ShieldCheck className="h-4 w-4" />
                <span>{t('GST Tax Invoice')}{shop.gstNumber ? ` · GSTIN: ${shop.gstNumber}` : ''}</span>
              </>
            ) : (
              <>
                <FileText className="h-4 w-4" />
                <span>{t('Cash Memo / Retail Bill')}</span>
              </>
            )}
          </div>
        </div>

        {/* Bill Metadata Grid */}
        <div className="border-b border-slate-100 bg-slate-50/50 p-5 grid grid-cols-2 gap-4 text-xs">
          <div>
            <p className="font-semibold text-slate-500 uppercase tracking-wider">{t('Bill Number')}</p>
            <p className="mt-0.5 text-sm font-black text-slate-900 font-mono">{bill.billNumber}</p>
          </div>
          <div>
            <p className="font-semibold text-slate-500 uppercase tracking-wider">{t('Date & Time')}</p>
            <p className="mt-0.5 text-sm font-bold text-slate-800 flex items-center gap-1">
              <Clock className="h-3.5 w-3.5 text-slate-400" />
              {formattedDate}
            </p>
          </div>
          {bill.customerName && (
            <div>
              <p className="font-semibold text-slate-500 uppercase tracking-wider">{t('Customer')}</p>
              <p className="mt-0.5 text-sm font-bold text-slate-800">{bill.customerName}</p>
            </div>
          )}
          <div>
            <p className="font-semibold text-slate-500 uppercase tracking-wider">{t('Payment Method')}</p>
            <p className="mt-0.5 text-sm font-bold text-slate-800 uppercase flex items-center gap-1">
              <CreditCard className="h-3.5 w-3.5 text-slate-400" />
              {t(bill.paymentMethod?.toLowerCase() === "credit" ? "Credit" : bill.paymentMethod?.toLowerCase() === "card" ? "Card" : bill.paymentMethod?.toLowerCase() === "upi" ? "UPI" : "Cash")}
            </p>
          </div>
        </div>

        {/* Itemized Table */}
        <div className="p-5">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-xs font-bold uppercase tracking-wider text-slate-500">
                <th className="pb-2.5">{t('Item')}</th>
                <th className="pb-2.5 text-center">{t('Qty')}</th>
                <th className="pb-2.5 text-right">{t('Rate')}</th>
                <th className="pb-2.5 text-right">{t('Amount')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {bill.items.map((item, idx) => (
                <tr key={idx} className="align-top">
                  <td className="py-3 pr-2">
                    <p className="font-bold text-slate-900">{item.productName}</p>
                    {bill.isGstBill && item.gstRate > 0 && (
                      <span className="inline-block mt-0.5 rounded bg-blue-50 px-1.5 py-0.5 text-[10px] font-semibold text-blue-700">
                        GST {item.gstRate}%
                      </span>
                    )}
                  </td>
                  <td className="py-3 px-2 text-center text-slate-700 font-medium">
                    {item.quantity} <span className="text-xs text-slate-500">{item.unitName}</span>
                  </td>
                  <td className="py-3 px-2 text-right text-slate-700 font-mono">
                    ₹{item.unitPrice.toFixed(2)}
                  </td>
                  <td className="py-3 pl-2 text-right font-black text-slate-900 font-mono">
                    ₹{item.subtotal.toFixed(2)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {/* Totals Section */}
          <div className="mt-5 border-t border-slate-200 pt-4 space-y-2 text-sm">
            <div className="flex justify-between text-slate-600">
              <span>{t('Subtotal')}</span>
              <span className="font-mono">₹{bill.totalAmount.toFixed(2)}</span>
            </div>
            {bill.discountAmount > 0 && (
              <div className="flex justify-between text-emerald-600 font-semibold">
                <span>{t('Discount')}</span>
                <span className="font-mono">−₹{bill.discountAmount.toFixed(2)}</span>
              </div>
            )}
            {bill.isGstBill && bill.taxAmount > 0 && (
              <>
                <div className="flex justify-between text-slate-600 text-xs">
                  <span>CGST</span>
                  <span className="font-mono">₹{bill.cgstAmount.toFixed(2)}</span>
                </div>
                <div className="flex justify-between text-slate-600 text-xs">
                  <span>SGST</span>
                  <span className="font-mono">₹{bill.sgstAmount.toFixed(2)}</span>
                </div>
              </>
            )}
            <div className="flex items-baseline justify-between border-t border-slate-900 pt-3 text-slate-950">
              <span className="text-base font-black">{t('Grand Total')}</span>
              <span className="text-3xl font-black tracking-tight font-mono">
                ₹{bill.netAmount.toFixed(2)}
              </span>
            </div>
          </div>

          <div className="mt-6 rounded-2xl bg-slate-50 p-3 text-center text-xs text-slate-500">
            <CheckCircle2 className="inline h-4 w-4 mr-1 text-emerald-600" />
            Thank you for shopping with {shop.businessName}!
          </div>
        </div>

        {/* Customer Action Buttons (Hidden on Print) */}
        <div className="p-5 pt-0 grid grid-cols-1 sm:grid-cols-2 gap-3 print:hidden">
          <button
            type="button"
            onClick={() => window.print()}
            className="flex min-h-[48px] items-center justify-center gap-2 rounded-2xl bg-slate-900 px-5 text-sm font-bold text-white shadow-md active:bg-slate-800 transition"
          >
            <Printer className="h-4 w-4" />
            <span>{t('Download / Print PDF')}</span>
          </button>

          {whatsappUrl && (
            <a
              href={whatsappUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex min-h-[48px] items-center justify-center gap-2 rounded-2xl bg-emerald-600 px-5 text-sm font-bold text-white shadow-md active:bg-emerald-700 transition"
            >
              <MessageCircle className="h-5 w-5" />
              <span>{t('Message Shop on WhatsApp')}</span>
            </a>
          )}
        </div>
      </article>
    </main>
  );
};
