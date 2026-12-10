import { scoreProductQuery } from '../../utils/phoneticSearch';
import { useI18n } from '../../i18n/I18nContext';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  Banknote,
  Barcode,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  CreditCard,
  Link as LinkIcon,
  MessageCircle,
  Minus,
  Plus,
  Printer,
  QrCode,
  Search,
  Settings2,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { useRole } from '../../context/RoleContext';
import { GlobalBarcodeScanner } from '../../components/scanner/GlobalBarcodeScanner';
import { ModalBackdrop } from '../../components/ui/DismissOnOutsideClick';
import { CartItem, PosProduct, PosUnitTier, SaleReceipt } from './types';
import { CreateRetailProductInput, PosService } from './posService';
import { EARLY_ACCESS_UNLOCK_ALL, UpgradeRequiredBanner } from '../subscriptions/UpgradeRequiredBanner';
import { UpgradeRequiredError } from '../subscriptions/subscriptionService';
import { OfflineNetworkError } from '../../offline/networkFetch';
import { cachePosCatalog, enqueueOfflineEvent, offlineEventId, readCachedPosCatalog, watchOfflineReceipt } from '../../offline/syncEngine';

interface PosBillingViewProps {
  onBackToOverview?: () => void;
  onOpenRestockHub?: () => void;
}

type PaymentMethod = 'cash' | 'upi' | 'card' | 'credit';

const freshProduct = (): CreateRetailProductInput => ({
  productName: '',
  brandName: '',
  barcode: '',
  unitOfMeasure: 'piece',
  costPrice: 0,
  sellingPrice: 0,
  initialStock: 0,
  lowStockThreshold: 10,
});

export const PosBillingView: React.FC<PosBillingViewProps> = ({ onBackToOverview, onOpenRestockHub }) => {
  const { t } = useI18n();
  const navigate = useNavigate();
  const location = useLocation();
  const { retailerSubRole, requiresCounterSecurity, isPinUnlocked, promptOwnerPin, user, hasPermission } = useRole();
  const [products, setProducts] = useState<PosProduct[]>([]);
  const [cart, setCartState] = useState<CartItem[]>([]);
  const cartRef = useRef<CartItem[]>([]);
  const setCart = (update: CartItem[] | ((current: CartItem[]) => CartItem[])) => {
    cartRef.current = typeof update === 'function' ? update(cartRef.current) : update;
    setCartState(cartRef.current);
  };
  const [searchQuery, setSearchQuery] = useState('');
  const [scanNotice, setScanNotice] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);
  const [isLoadingProducts, setIsLoadingProducts] = useState(true);
  const [offlineCatalog, setOfflineCatalog] = useState(false);
  const tenantId = user?.id;
  const posTenant = useRef(tenantId);
  posTenant.current = tenantId;
  const posMounted = useRef(false);
  const [productLoadError, setProductLoadError] = useState<string | null>(null);
  const [checkoutError, setCheckoutError] = useState<string | null>(null);
  const [checkoutUpgrade, setCheckoutUpgrade] = useState<UpgradeRequiredError>();
  const [checkingOut, setCheckingOut] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  useEffect(() => {
    const closeAdvanced = () => setAdvancedOpen(false);
    window.addEventListener('sharvin:close-overlays', closeAdvanced);
    return () => window.removeEventListener('sharvin:close-overlays', closeAdvanced);
  }, []);
  const [alwaysShowCustomer] = useState(
    () => localStorage.getItem('sharvin_pos_always_show_customer') === 'true',
  );
  const [isAddProductOpen, setIsAddProductOpen] = useState(false);
  const [isCreatingProduct, setIsCreatingProduct] = useState(false);
  const [productFormError, setProductFormError] = useState<string | null>(null);
  const [newProduct, setNewProduct] = useState<CreateRetailProductInput>(freshProduct);
  const [discountPercent, setDiscountPercent] = useState(0);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('cash');
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [isGstBill, setIsGstBill] = useState(false);
  const hasGstin = Boolean(user?.profile?.gstNumber?.trim());
  const canLinkBarcodes = hasPermission('inventory.manage') || hasPermission('catalog.manage');
  const checkoutAttempt = useRef<{ payload: string; eventId: string } | null>(null);
  const checkoutPending = useRef(false);
  const [activeReceipt, setActiveReceipt] = useState<SaleReceipt | null>(null);
  const [receiptWhatsapp, setReceiptWhatsapp] = useState('');
  const [copiedLink, setCopiedLink] = useState(false);
  const [scanReturnTo, setScanReturnTo] = useState<string | null>(null);

  // Self-healing unknown barcode state
  const [unknownBarcode, setUnknownBarcode] = useState<string | null>(null);
  const [isLinkModalOpen, setIsLinkModalOpen] = useState(false);
  const [linkSelectedProductId, setLinkSelectedProductId] = useState('');
  const [linkSelectedTierId, setLinkSelectedTierId] = useState('');
  const [isLinkingBarcode, setIsLinkingBarcode] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const scanNoticeTimer = useRef<number | null>(null);
  const processedLaunchScan = useRef<unknown>(null);

  const loadProducts = async () => {
    if (!tenantId) return;
    setIsLoadingProducts(true);
    setProductLoadError(null);
    try {
      const current = await PosService.listProducts(tenantId);
      if (!posMounted.current || posTenant.current !== tenantId) return;
      setProducts(current);
      setOfflineCatalog(false);
      await cachePosCatalog(tenantId, current).catch(() => {});
    } catch (error) {
      if (!posMounted.current || posTenant.current !== tenantId) return;
      if (error instanceof OfflineNetworkError) {
        const cached = await readCachedPosCatalog(tenantId).catch(() => []);
        if (!posMounted.current || posTenant.current !== tenantId) return;
        setProducts(cached);
        setOfflineCatalog(true);
        if (!cached.length) setProductLoadError('No saved shop stock is available. Open POS online to download your catalog.');
        return;
      }
      setProducts([]);
      setOfflineCatalog(false);
      setProductLoadError(error instanceof Error ? error.message : 'Could not load inventory.');
    } finally {
      if (posMounted.current && posTenant.current === tenantId) setIsLoadingProducts(false);
    }
  };

  useEffect(() => {
    posMounted.current = true;
    setProducts([]);
    setCart([]);
    setActiveReceipt(null);
    checkoutAttempt.current = null;
    const refresh = (event: Event) => {
      const eventTenant = (event as CustomEvent<{ tenantId?: string }>).detail?.tenantId;
      if (!eventTenant || eventTenant === tenantId) void loadProducts();
    };
    void loadProducts();
    window.addEventListener('online', refresh);
    window.addEventListener('offline', refresh);
    window.addEventListener('sharvin:inventory-refresh', refresh);
    return () => {
      posMounted.current = false;
      window.removeEventListener('online', refresh);
      window.removeEventListener('offline', refresh);
      window.removeEventListener('sharvin:inventory-refresh', refresh);
    };
  }, [tenantId]);
  useEffect(() => {
    const eventId = activeReceipt?.offlineEventId;
    if (!tenantId || !eventId) return;
    return watchOfflineReceipt(tenantId, eventId, (row) => {
      if (!row) return;
      setActiveReceipt((current) => {
        if (current?.offlineEventId !== eventId) return current;
        if (row.status === 'applied' && row.result?.billNumber) {
          const { publicBillToken, ...receiptResult } = row.result;
          return { ...current, ...receiptResult, publicBillToken: publicBillToken ?? undefined,
            offlineEventId: undefined, offlineConflict: undefined };
        }
        const conflict = row.status === 'conflict' ? row.errorMessage : undefined;
        return current.offlineConflict === conflict ? current : { ...current, offlineConflict: conflict };
      });
    });
  }, [tenantId, activeReceipt?.offlineEventId]);
  useEffect(() => () => {
    if (scanNoticeTimer.current !== null) window.clearTimeout(scanNoticeTimer.current);
  }, []);

  const showNotice = (tone: 'success' | 'error', text: string) => {
    setScanNotice({ tone, text });
    if (scanNoticeTimer.current !== null) window.clearTimeout(scanNoticeTimer.current);
    scanNoticeTimer.current = window.setTimeout(() => setScanNotice(null), 3500);
  };

  const addToCart = (product: PosProduct, specificTier?: PosUnitTier) => {
    if (checkoutPending.current) return false;
    if (product.currentStock <= 0) {
      showNotice('error', `${product.productName} is out of stock.`);
      return false;
    }

    const tier = specificTier || product.unitTiers?.find((t) => t.isBaseUnit);
    const conversionFactor = tier ? tier.conversionFactor : 1;
    const unitName = tier ? tier.tierName : (product.unitOfMeasure || 'piece');
    const unitTierId = tier?.id;
    const unitPrice = tier?.retailPrice ?? (product.sellingPrice * conversionFactor);

    const currentBaseQtyInCart = cartRef.current
      .filter((item) => item.product.productId === product.productId)
      .reduce((sum, item) => sum + item.quantity * item.conversionFactor, 0);

    if (currentBaseQtyInCart + conversionFactor > product.currentStock) {
      showNotice('error', `Only ${product.currentStock} ${product.unitOfMeasure || 'units'} available in stock.`);
      return false;
    }

    setCart((current) => {
      const found = current.find(
        (item) => item.product.productId === product.productId && item.unitTierId === unitTierId
      );
      if (found) {
        return current.map((item) =>
          item.product.productId === product.productId && item.unitTierId === unitTierId
            ? { ...item, quantity: item.quantity + 1 }
            : item
        );
      }
      return [
        ...current,
        {
          product,
          quantity: 1,
          discount: 0,
          unitTierId,
          unitName,
          conversionFactor,
          unitPrice,
        },
      ];
    });

    setSearchQuery('');
    showNotice(
      'success',
      `Added 1 ${unitName}${conversionFactor > 1 ? ` (${conversionFactor} pcs)` : ''} — ${product.productName}`
    );
    return true;
  };

  const switchItemTier = (productId: string, currentTierId: string | undefined, newTier: PosUnitTier) => {
    if (checkoutPending.current || currentTierId === newTier.id) return;
    const current = cartRef.current;
    const selected = current.find((item) => item.product.productId === productId && item.unitTierId === currentTierId);
    if (!selected) return;
    const sameTier = current.find((item) => item.product.productId === productId && item.unitTierId === newTier.id);
    const stock = products.find((product) => product.productId === productId)?.currentStock ?? selected.product.currentStock;
    const otherBaseQty = current.filter((item) => item.product.productId === productId && item !== selected)
      .reduce((sum, item) => sum + item.quantity * item.conversionFactor, 0);
    if (otherBaseQty + selected.quantity * newTier.conversionFactor > stock) {
      showNotice('error', `Only ${stock} base units available in stock.`);
      return;
    }
    if (sameTier) {
      setCart(current.filter((item) => item !== selected).map((item) => item === sameTier ? {
        ...item, quantity: item.quantity + selected.quantity, discount: item.discount + selected.discount,
      } : item));
    } else {
      setCart(current.map((item) => item === selected ? {
        ...item, unitTierId: newTier.id, unitName: newTier.tierName, conversionFactor: newTier.conversionFactor,
        unitPrice: newTier.retailPrice ?? item.product.sellingPrice * newTier.conversionFactor,
      } : item));
    }
  };

  const addBarcode = async (rawCode: string) => {
    if (activeReceipt || checkoutPending.current || isLinkModalOpen || !rawCode.trim()) return;
    const code = rawCode.trim();

    // 1. Check if any loaded product tier matches this barcode (Outer-Box Method B)
    for (const p of products) {
      const matchedTier = p.unitTiers?.find(
        (t) => t.barcode?.trim() === code
      );
      if (matchedTier) {
        addToCart(p, matchedTier);
        return;
      }
    }

    // 2. Check if product base barcode matches
    const product = products.find((item) => item.barcode?.trim() === code);
    if (product) {
      addToCart(product);
      return;
    }

    // 3. Fallback: check remote barcode lookup
    try {
      const lookup = await PosService.lookupBarcode(rawCode.trim());
      if (lookup?.product) {
        const foundLocal = products.find((p) => p.productId === lookup.product.id);
        if (foundLocal) {
          const tier = lookup.matchedTier;
          if (tier.id !== null) {
            const matchedTier = { ...tier, id: tier.id };
            addToCart({ ...foundLocal, unitTiers: [...(foundLocal.unitTiers ?? []).filter((t) => t.id !== tier.id), matchedTier] }, matchedTier);
          } else {
            addToCart(foundLocal);
          }
          return;
        }
      }
    } catch (error) {
      showNotice('error', error instanceof Error ? error.message : 'Could not look up this barcode.');
      return;
    }

    // 4. Barcode not recognized: Show Self-Healing Banner
    setUnknownBarcode(rawCode.trim());
    showNotice('error', `Barcode "${rawCode.trim()}" is not linked yet.`);
  };

  const handleLinkBarcode = async () => {
    if (!unknownBarcode || !linkSelectedTierId || isLinkingBarcode) {
      setLinkError('Select a product and packing unit tier.');
      return;
    }
    setIsLinkingBarcode(true);
    setLinkError(null);
    try {
      await PosService.attachTierBarcode(linkSelectedTierId, unknownBarcode);
      const reloaded = await PosService.listProducts(tenantId);
      setProducts(reloaded);

      const targetProduct = reloaded.find((p) => p.productId === linkSelectedProductId);
      const targetTier = targetProduct?.unitTiers?.find((t) => t.id === linkSelectedTierId);
      if (targetProduct && targetTier) addToCart(targetProduct, targetTier);
      setUnknownBarcode(null);
      setIsLinkModalOpen(false);
      setLinkSelectedProductId('');
      setLinkSelectedTierId('');
    } catch (err: any) {
      setLinkError(err.message || 'Failed to link barcode.');
    } finally {
      setIsLinkingBarcode(false);
    }
  };

  useEffect(() => {
    const handler = (event: Event) => {
      const barcode = (event as CustomEvent<{ barcode?: string }>).detail?.barcode;
      if (barcode) void addBarcode(barcode);
    };
    window.addEventListener('sharvin:barcode-scanned', handler);
    return () => window.removeEventListener('sharvin:barcode-scanned', handler);
  }, [products, cart, activeReceipt, isLinkModalOpen]);

  useEffect(() => {
    const state = location.state as { scannedBarcode?: string; returnTo?: string } | null;
    if (!state?.scannedBarcode || processedLaunchScan.current === location.state) return;
    processedLaunchScan.current = location.state;
    if (state.returnTo && !state.returnTo.startsWith('/pos')) setScanReturnTo(state.returnTo);
    void addBarcode(state.scannedBarcode);
    navigate('/pos', { replace: true, state: null });
  }, [location.state, products]);

  useEffect(() => {
    if (activeReceipt) return;
    const handler = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.matches('input, textarea, select') || target?.isContentEditable) return;
      if (event.ctrlKey || event.metaKey || event.altKey || event.key.length !== 1) return;
      searchInputRef.current?.focus();
      setSearchQuery((value) => value + event.key);
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [activeReceipt]);

  const filteredProducts = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return [];
    return products
      .map((product) => ({ product, score: scoreProductQuery(product, query) }))
      .filter(({ score }) => score >= 0)
      .sort((a, b) => b.score - a.score)
      .map(({ product }) => product)
      .slice(0, 8);
  }, [products, searchQuery]);

  const updateQuantity = (productId: string, unitTierId: string | undefined, delta: number) => {
    if (checkoutPending.current) return;
    setCart((current) =>
      current.flatMap((item) => {
        if (item.product.productId !== productId || item.unitTierId !== unitTierId) return [item];
        const nextQty = item.quantity + delta;
        if (nextQty <= 0) return [];

        const otherCartBaseQty = current
          .filter((other) => other.product.productId === productId && other !== item)
          .reduce((sum, other) => sum + other.quantity * other.conversionFactor, 0);

        const stock = products.find((product) => product.productId === productId)?.currentStock ?? item.product.currentStock;
        if (delta > 0 && otherCartBaseQty + nextQty * item.conversionFactor > stock) {
          showNotice('error', `Only ${stock} base units available in stock.`);
          return [item];
        }
        return [{ ...item, quantity: nextQty }];
      })
    );
  };

  const subtotal = useMemo(
    () => cart.reduce((sum, item) => sum + Math.round(item.unitPrice * 100) * item.quantity - Math.round(item.discount * 100), 0) / 100,
    [cart]
  );
  const discountAmount = Math.round(subtotal * discountPercent) / 100;
  const taxableFraction = subtotal ? (subtotal - discountAmount) / subtotal : 0;
  const taxPaise = isGstBill && hasGstin ? cart.reduce((sum, item) => {
    const linePaise = Math.round(item.unitPrice * 100) * item.quantity - Math.round(item.discount * 100);
    return sum + Math.round(linePaise * taxableFraction * (item.product.gstRate ?? 0) / 100 + 1e-9);
  }, 0) : 0;
  const estimatedTaxAmount = taxPaise / 100;
  const cgstPaise = Math.ceil(taxPaise / 2);
  const grandTotal = Math.max(0, subtotal - discountAmount + estimatedTaxAmount);
  const itemCount = cart.reduce((sum, item) => sum + item.quantity, 0);

  const selectPayment = (method: PaymentMethod) => {
    if (method === 'credit' && requiresCounterSecurity && retailerSubRole === 'cashier' && !isPinUnlocked) {
      promptOwnerPin('authorize customer Udhaar credit line');
      return;
    }
    setPaymentMethod(method);
  };

  const changeDiscount = (value: number) => {
    if (value > 0 && requiresCounterSecurity && retailerSubRole === 'cashier' && !isPinUnlocked) {
      promptOwnerPin('authorize customer price discount');
      return;
    }
    setDiscountPercent(Math.min(100, Math.max(0, value)));
  };

  const clearCart = () => {
    setCart([]);
    setCustomerName('');
    setCustomerPhone('');
    setDiscountPercent(0);
  };

  const checkout = async () => {
    if (!tenantId || !cartRef.current.length || checkoutPending.current) return;
    const phone = customerPhone.trim();
    if (phone && !/^[6-9]\d{9}$/.test(phone)) {
      setCheckoutError('Enter a valid 10-digit Indian mobile number starting with 6-9.');
      return;
    }
    if (paymentMethod === 'credit' && !phone) {
      setCheckoutError(`Add customer phone number for Udhaar.`);
      return;
    }
    checkoutPending.current = true;
    setCheckingOut(true);
    setCheckoutError(null);
    setCheckoutUpgrade(undefined);
    try {
      const input = {
        customerName: customerName.trim() || undefined,
        customerPhone: phone || undefined,
        paymentMethod,
        discountAmount,
        taxAmount: 0,
        isGstBill: isGstBill && hasGstin,
        items: cartRef.current.map(({ product, quantity, discount, unitPrice, unitTierId }) => ({
          productId: product.productId,
          quantity,
          unitPrice,
          discount,
          unitTierId,
        })),
      };
      const payload = JSON.stringify(input);
      if (checkoutAttempt.current?.payload !== payload) {
        checkoutAttempt.current = { payload, eventId: offlineEventId() };
      }
      const clientEventId = checkoutAttempt.current.eventId;
      let receipt: SaleReceipt;
      try {
        receipt = await PosService.recordSale({ ...input, clientEventId }, tenantId);
      } catch (error) {
        if (!(error instanceof OfflineNetworkError)) throw error;
        if (posTenant.current !== tenantId) return;
        const lines = cartRef.current;
        receipt = {
          offlineEventId: clientEventId, saleId: clientEventId, billNumber: `OFF-${clientEventId.slice(0, 8).toUpperCase()}`,
          saleDate: new Date().toISOString(), isGstBill: input.isGstBill,
          totalAmount: subtotal, discountAmount, taxAmount: estimatedTaxAmount, netAmount: grandTotal,
          cgstAmount: cgstPaise / 100, sgstAmount: (taxPaise - cgstPaise) / 100, paymentMethod,
          customerName: input.customerName, customerPhone: input.customerPhone, lowStockAlerts: [],
          items: lines.map((item, index) => ({
            id: `${clientEventId}-${index}`, productName: item.product.productName, quantity: item.quantity,
            unitPrice: item.unitPrice, discount: item.discount, unitName: item.unitName,
            subtotal: Math.max(0, item.unitPrice * item.quantity - item.discount),
            baseUnitQuantity: item.quantity * item.conversionFactor, remainingStock: null,
          })),
        };
        await enqueueOfflineEvent(tenantId, 'pos_sale', input, {
          clientEventId, receipt, stock: lines.map((item) => ({ productId: item.product.productId, baseUnitQuantity: item.quantity * item.conversionFactor })),
        });
        const cached = await readCachedPosCatalog(tenantId).catch(() => []);
        if (!posMounted.current || posTenant.current !== tenantId) return;
        setProducts(cached);
        setOfflineCatalog(true);
      }
      if (posTenant.current !== tenantId) return;
      checkoutAttempt.current = null;
      setActiveReceipt(receipt);
      setReceiptWhatsapp(receipt.customerPhone || customerPhone || '');
      clearCart();
      if (!receipt.offlineEventId) window.dispatchEvent(new CustomEvent('sharvin:inventory-refresh', { detail: { tenantId } }));
    } catch (error) {
      if (error instanceof UpgradeRequiredError && !EARLY_ACCESS_UNLOCK_ALL) setCheckoutUpgrade(error);
      else setCheckoutError(error instanceof Error ? error.message : 'Could not complete the sale.');
    } finally {
      checkoutPending.current = false;
      setCheckingOut(false);
    }
  };

  const createProduct = async (event: React.FormEvent) => {
    event.preventDefault();
    setProductFormError(null);
    if (!newProduct.productName.trim() || newProduct.sellingPrice <= 0 || newProduct.initialStock < 0) {
      setProductFormError('Enter a product name, valid selling price, and opening stock.');
      return;
    }
    setIsCreatingProduct(true);
    try {
      const created = await PosService.createProduct({
        ...newProduct,
        productName: newProduct.productName.trim(),
        brandName: newProduct.brandName?.trim() || undefined,
        barcode: newProduct.barcode?.trim() || undefined,
      });
      setProducts((current) => [created, ...current.filter((item) => item.productId !== created.productId)]);
      setNewProduct(freshProduct());
      setIsAddProductOpen(false);
      showNotice('success', `${created.productName} added to inventory.`);
    } catch (error) {
      setProductFormError(error instanceof Error ? error.message : 'Could not create this product.');
    } finally {
      setIsCreatingProduct(false);
    }
  };

  const closeReceipt = () => {
    const returnTo = scanReturnTo;
    setActiveReceipt(null);
    setScanReturnTo(null);
    if (returnTo) navigate(returnTo, { replace: true });
  };

  const selectedLinkProduct = useMemo(
    () => products.find((p) => p.productId === linkSelectedProductId),
    [products, linkSelectedProductId]
  );
  const linkableTiers = selectedLinkProduct?.unitTiers?.filter((tier) => tier.canLinkBarcode) ?? [];

  const publicBillUrl = activeReceipt?.publicBillToken
    ? `${window.location.origin}/bill/${activeReceipt.publicBillToken}`
    : '';

  const cleanWhatsappPhone = (receiptWhatsapp || '').replace(/\D/g, '');
  const validWhatsappPhone = !cleanWhatsappPhone || /^[6-9]\d{9}$/.test(cleanWhatsappPhone);
  const targetWhatsappPhone = validWhatsappPhone && cleanWhatsappPhone ? `91${cleanWhatsappPhone}` : '';
  const whatsappShareText = activeReceipt
    ? `Namaste! Here is your bill from ${user?.businessName || 'Our Store'}:\nBill No: ${activeReceipt.billNumber}\nAmount: ₹${activeReceipt.netAmount.toFixed(2)}${publicBillUrl
      ? `\nView Digital Bill: ${publicBillUrl}` : '\nSaved offline. Final bill confirmation is pending.'}\nThank you!`
    : '';

  return (
    <div className="mx-auto max-w-3xl space-y-6 pb-36 font-sans">
      {/* Self-Healing Barcode Banner */}
      {unknownBarcode && (
        <aside
          role="region"
          aria-label="Unlinked barcode notification"
          className="rounded-2xl border-2 border-amber-300 bg-amber-50 p-4 shadow-md flex flex-col sm:flex-row sm:items-center justify-between gap-3 animate-in fade-in duration-200"
        >
          <div className="flex items-center gap-3">
            <Barcode className="h-7 w-7 text-amber-700 shrink-0" />
            <div>
              <p className="text-base font-black text-amber-950">
                {t('Barcode')} <span className="font-mono bg-amber-200/80 px-2 py-0.5 rounded text-amber-900">{unknownBarcode}</span> not linked yet
              </p>
              <p className="text-xs text-amber-800">Assign this box/item barcode to a product and unit tier in 1 tap.</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {canLinkBarcodes && <button
              type="button"
              onClick={() => {
                setLinkError(null);
                const product = products.find((item) => item.unitTiers?.some((tier) => tier.canLinkBarcode)) ?? products[0];
                setLinkSelectedProductId(product?.productId || '');
                setLinkSelectedTierId(product?.unitTiers?.find((tier) => tier.canLinkBarcode)?.id || '');
                setIsLinkModalOpen(true);
              }}
              className="min-h-[48px] px-5 rounded-xl bg-amber-800 text-white font-bold text-base shadow-sm active:bg-amber-900 transition flex items-center justify-center gap-1.5"
            >
              <LinkIcon className="h-4 w-4" /> Link to Product &amp; Unit Tier
            </button>}
            <button
              type="button"
              onClick={() => setUnknownBarcode(null)}
              className="min-h-[48px] min-w-[48px] grid place-items-center rounded-xl text-amber-700 hover:bg-amber-100"
              aria-label="Dismiss barcode notice"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </aside>
      )}

      {/* Header & Search */}
      <section className="space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            {onBackToOverview && (
              <button
                type="button"
                onClick={onBackToOverview}
                className="grid h-10 w-10 place-items-center rounded-full bg-white shadow-sm border border-slate-100 text-slate-700"
                aria-label="Back to overview"
              >
                <ArrowLeft className="h-5 w-5" />
              </button>
            )}
            <div>
              <p className="text-sm font-medium text-slate-500">{t('Retail POS')}</p>
              <h1 className="text-3xl font-black tracking-tight text-slate-950">{t('Multi-Unit Counter')}</h1>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {hasPermission('inventory.read') && (
              <button
                type="button"
                onClick={onOpenRestockHub ?? (() => navigate('/inventory'))}
                className="hidden sm:flex min-h-11 items-center gap-2 rounded-full bg-blue-50 px-4 text-sm font-bold text-blue-700 shadow-sm active:bg-blue-100"
              >
                {t('Restock Hub')}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                window.dispatchEvent(new Event('sharvin:close-overlays'));
                setAdvancedOpen(true);
              }}
              className="flex min-h-11 items-center gap-2 rounded-full bg-white px-4 text-sm font-bold text-slate-700 shadow-sm active:bg-slate-100"
            >
              <Settings2 className="h-5 w-5" /> {t('Advanced')}
            </button>
          </div>
        </div>

        {scanReturnTo && (
          <button
            type="button"
            onClick={() => {
              navigate(scanReturnTo, { replace: true });
              setScanReturnTo(null);
            }}
            className="w-full rounded-2xl bg-blue-50 px-4 py-3 text-left text-sm font-semibold text-blue-700"
          >
            Scan-to-bill active · Tap to return without checkout
          </button>
        )}

        <GlobalBarcodeScanner variant="hero" showFloatingButton={false} />

        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (filteredProducts[0]) addToCart(filteredProducts[0]);
            else if (searchQuery.trim()) void addBarcode(searchQuery);
          }}
          className="relative"
        >
          <Search className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-slate-400" />
          <input
            ref={searchInputRef}
            value={searchQuery}
            maxLength={100}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder={t('Search item (tel, khnd, chokha) or scan barcode')}
            autoComplete="off"
            className="h-14 w-full rounded-2xl bg-white pl-12 pr-4 text-base font-medium text-slate-900 shadow-sm outline-none ring-blue-500 focus:ring-2"
          />
        </form>

        {scanNotice && (
          <div
            role="status"
            className={`rounded-2xl px-4 py-3 text-sm font-semibold flex items-center gap-2 ${
              scanNotice.tone === 'success' ? 'bg-emerald-50 text-emerald-800' : 'bg-rose-50 text-rose-800'
            }`}
          >
            {scanNotice.tone === 'success' ? <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-600" /> : <AlertTriangle className="h-5 w-5 shrink-0 text-rose-600" />}
            <span>{scanNotice.text}</span>
          </div>
        )}

        {!!searchQuery.trim() && (
          <div className="overflow-hidden rounded-2xl bg-white shadow-lg border border-slate-100 divide-y divide-slate-100">
            {filteredProducts.length ? (
              filteredProducts.map((product) => (
                <div key={product.productId} className="p-3 hover:bg-slate-50 transition">
                  <div className="flex items-center justify-between gap-3">
                    <button
                      type="button"
                      disabled={product.currentStock <= 0}
                      onClick={() => addToCart(product)}
                      className="flex-1 text-left disabled:opacity-40"
                    >
                      <span className="block text-sm font-bold text-slate-900">{product.productName}</span>
                      <span className="text-xs text-slate-500">
                        Stock: {product.currentStock} {product.unitOfMeasure || 'units'}
                        {product.nearestExpiryDate && ` · Exp: ${new Date(product.nearestExpiryDate).toLocaleDateString()}`}
                      </span>
                    </button>
                    <span className="text-lg font-black text-slate-950 font-mono">
                      ₹{product.sellingPrice.toFixed(2)}
                    </span>
                  </div>
                  {/* Multi-unit direct add buttons from search */}
                  {product.unitTiers && product.unitTiers.length > 1 && (
                    <div className="mt-2 flex flex-wrap gap-1.5 pt-1.5 border-t border-slate-50">
                      {product.unitTiers.map((tier) => (
                        <button
                          key={tier.id}
                          type="button"
                          onClick={() => addToCart(product, tier)}
                          className="px-2.5 py-1 rounded-lg bg-blue-50 text-blue-700 hover:bg-blue-100 text-xs font-bold transition flex items-center gap-1"
                        >
                          <span>+1 {tier.tierName}</span>
                          <span className="opacity-75">({tier.conversionFactor} pcs)</span>
                          <span className="font-mono text-slate-900 ml-1">
                            ₹{(tier.retailPrice ?? product.sellingPrice * tier.conversionFactor).toFixed(2)}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ))
            ) : (
              <p className="px-4 py-5 text-center text-sm text-slate-500">{t('No product found')}</p>
            )}
          </div>
        )}

        {offlineCatalog && <p role="status" className="rounded-xl bg-amber-50 p-3 text-base font-semibold text-amber-950">
          {t('Offline Mode — Billing from saved shop stock. Bills will auto-sync when internet returns.')}
        </p>}
        {isLoadingProducts && <p className="py-4 text-center text-sm text-slate-500">{t('Loading store inventory…')}</p>}
        {productLoadError && (
          <button
            type="button"
            onClick={() => void loadProducts()}
            className="w-full rounded-2xl bg-rose-50 px-4 py-3 text-sm font-semibold text-rose-700"
          >
            {productLoadError} · {t('Tap to retry')}
          </button>
        )}
      </section>

      {/* Cart & Items List */}
      <section className="space-y-4">
        <div className="flex items-end justify-between">
          <div>
            <p className="text-sm font-medium text-slate-500">{t('Current Bill Items')}</p>
            <h2 className="text-2xl font-black text-slate-950">
              {t(itemCount === 1 ? '{count} pack in cart' : '{count} packs in cart', { count: itemCount })}
            </h2>
          </div>
          {cart.length > 0 && (
            <button type="button" onClick={clearCart} className="flex min-h-11 items-center gap-1.5 px-2 text-sm font-bold text-rose-600">
              <Trash2 className="h-4 w-4" /> {t('Clear Cart')}
            </button>
          )}
        </div>

        {cart.length === 0 ? (
          <div className="py-14 text-center rounded-3xl bg-white border border-dashed border-slate-200">
            <Barcode className="mx-auto h-12 w-12 text-slate-300" />
            <p className="mt-3 text-base font-semibold text-slate-500">{t('Scan a piece or an outer carton barcode')}</p>
            <p className="text-xs text-slate-400 mt-1">Both single units and bulk cartons auto-resolve seamlessly.</p>
          </div>
        ) : (
          <div className="space-y-3">
            {cart.map((item) => (
              <article key={`${item.product.productId}-${item.unitTierId || 'base'}`} className="rounded-3xl bg-white p-5 shadow-sm border border-slate-100">
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0 flex-1">
                    <h3 className="truncate text-base font-bold text-slate-900">{item.product.productName}</h3>
                    <p className="mt-0.5 text-sm text-slate-500 font-mono">
                      ₹{item.unitPrice.toFixed(2)} per {item.unitName}
                    </p>
                  </div>
                  <p className="text-2xl font-black tracking-tight text-slate-950 font-mono">
                    ₹{(item.unitPrice * item.quantity).toFixed(2)}
                  </p>
                </div>

                {/* Method A: Inline Unit Selector Pills */}
                {item.product.unitTiers && item.product.unitTiers.length > 1 && (
                  <div className="mt-3">
                    <p className="text-xs font-semibold text-slate-400 mb-1.5 uppercase tracking-wider">Select Unit</p>
                    <div className="flex flex-wrap gap-1.5">
                      {item.product.unitTiers.map((tier) => {
                        const isActive = item.unitTierId ? item.unitTierId === tier.id : tier.isBaseUnit;
                        return (
                          <button
                            key={tier.id}
                            type="button"
                            onClick={() => switchItemTier(item.product.productId, item.unitTierId, tier)}
                            className={`min-h-[40px] px-3.5 py-1.5 rounded-xl text-xs font-bold transition flex items-center gap-1.5 ${
                              isActive
                                ? 'bg-blue-600 text-white shadow-sm ring-2 ring-blue-600 ring-offset-1'
                                : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                            }`}
                          >
                            <span>{tier.tierName}</span>
                            <span className="opacity-75">· {tier.conversionFactor}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Base Unit Calculation Preview */}
                <div className="mt-2 text-xs text-slate-500 flex items-center justify-between">
                  <span>
                    Total base stock: <strong className="text-slate-800">{item.quantity * item.conversionFactor} {item.product.unitOfMeasure || 'pcs'}</strong>
                  </span>
                  <span className="text-slate-400">Store stock: {item.product.currentStock} {item.product.unitOfMeasure || 'pcs'}</span>
                </div>

                {/* Quantity Controls */}
                <div className="mt-4 flex items-center justify-between border-t border-slate-100 pt-3">
                  <button
                    type="button"
                    onClick={() =>
                      setCart((current) =>
                        current.filter(
                          (entry) => !(entry.product.productId === item.product.productId && entry.unitTierId === item.unitTierId)
                        )
                      )
                    }
                    className="min-h-11 px-2 text-sm font-semibold text-slate-400 hover:text-rose-600"
                  >
                    Remove
                  </button>
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => updateQuantity(item.product.productId, item.unitTierId, -1)}
                      className="grid h-11 w-11 place-items-center rounded-full bg-slate-100 text-slate-800 active:bg-slate-200"
                      aria-label={`Reduce ${item.product.productName}`}
                    >
                      <Minus className="h-5 w-5" />
                    </button>
                    <span className="min-w-7 text-center text-xl font-black">{item.quantity}</span>
                    <button
                      type="button"
                      onClick={() => updateQuantity(item.product.productId, item.unitTierId, 1)}
                      className="grid h-11 w-11 place-items-center rounded-full bg-blue-600 text-white active:bg-blue-700"
                      aria-label={`Add ${item.product.productName}`}
                    >
                      <Plus className="h-5 w-5" />
                    </button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}

        {/* Payment Method Selector */}
        <div className="grid grid-cols-4 gap-2">
          {([
            ['cash', 'Cash', Banknote],
            ['upi', 'UPI', QrCode],
            ['card', 'Card', CreditCard],
            ['credit', 'Credit', BookOpen],
          ] as const).map(([method, label, Icon]) => (
            <button
              key={method}
              type="button"
              onClick={() => selectPayment(method)}
              aria-pressed={paymentMethod === method}
              className={`flex min-h-16 flex-col items-center justify-center gap-1 rounded-2xl text-xs font-bold transition ${
                paymentMethod === method ? 'bg-blue-600 text-white shadow-md shadow-blue-600/20' : 'bg-white text-slate-700 shadow-sm border border-slate-100'
              }`}
            >
              <Icon className="h-5 w-5" /> {t(label)}
            </button>
          ))}
        </div>

        {/* Customer Quick Input (Shown when Udhaar is chosen or alwaysShowCustomer is enabled) */}
        {(alwaysShowCustomer || paymentMethod === 'credit') && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-4 rounded-2xl bg-white shadow-sm border border-slate-100">
            <div>
              <label htmlFor="pos-customer-phone" className="text-xs font-bold text-slate-700 block mb-1">
                {t('Customer Phone')} {paymentMethod === 'credit' && <span className="text-rose-500">*</span>}
              </label>
              <input
                id="pos-customer-phone"
                type="tel"
                maxLength={10}
                pattern="[6-9][0-9]{9}"
                value={customerPhone}
                onChange={(e) => setCustomerPhone(e.target.value.replace(/\D/g, '').slice(0, 10))}
                placeholder={t('10-digit mobile number')}
                className="h-11 w-full rounded-xl bg-slate-50 border border-slate-200 px-3 text-sm font-semibold outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
            <div>
              <label htmlFor="pos-customer-name" className="text-xs font-bold text-slate-700 block mb-1">{t('Customer Name')}</label>
              <input
                id="pos-customer-name"
                type="text"
                value={customerName}
                onChange={(e) => setCustomerName(e.target.value)}
                placeholder="Optional name"
                className="h-11 w-full rounded-xl bg-slate-50 border border-slate-200 px-3 text-sm font-semibold outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
          </div>
        )}

        {/* Dual-Mode GST / Non-GST Toggle (Q8) */}
        <div className="rounded-2xl bg-white p-3 shadow-sm border border-slate-100 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <ShieldCheck className={`h-6 w-6 ${isGstBill ? 'text-blue-600' : 'text-slate-400'}`} />
            <div>
              <p className="text-sm font-black text-slate-900">
                {isGstBill ? t('Pakka GST Bill (Tax Invoice)') : t('Simple Bill (Non-GST / Cash Memo)')}
              </p>
              <p className="text-xs text-slate-500">
                {isGstBill ? t('Server calculates item-wise CGST/SGST') : t('Zero tax calculation · Standard retail memo')}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setIsGstBill((prev) => !prev)}
            disabled={!hasGstin || checkingOut}
            aria-pressed={isGstBill && hasGstin}
            title={hasGstin ? undefined : 'Add your shop GSTIN in Business Settings'}
            className={`min-h-[44px] px-4 rounded-xl text-xs font-bold transition ${
              isGstBill ? 'bg-blue-600 text-white shadow' : 'bg-slate-100 text-slate-700'
            }`}
          >
            {isGstBill ? t('Pakka GST Bill') : t('Simple Bill')}
          </button>
        </div>

        {/* Totals Breakdown */}
        {(discountAmount > 0 || isGstBill) && (
          <div className="flex flex-wrap justify-between gap-2 rounded-2xl bg-white px-4 py-3 text-sm text-slate-600 shadow-sm">
            <span>{t('Subtotal')}: ₹{subtotal.toFixed(2)}</span>
            {discountAmount > 0 && <span className="text-emerald-600">−₹{discountAmount.toFixed(2)}</span>}
            {isGstBill && hasGstin && <>
              <span className="font-semibold text-blue-700">CGST ₹{(cgstPaise / 100).toFixed(2)}</span>
              <span className="font-semibold text-blue-700">SGST ₹{((taxPaise - cgstPaise) / 100).toFixed(2)}</span>
            </>}
          </div>
        )}
      </section>

      {/* Floating Bottom Checkout Bar */}
      <div className="fixed inset-x-0 bottom-[calc(4rem+env(safe-area-inset-bottom))] z-30 bg-white/95 px-3 py-3 backdrop-blur transition-[left] duration-300 ease-out sm:px-5 lg:left-[var(--app-sidebar-offset)] lg:bottom-0 border-t border-slate-200/60">
        <div className="mx-auto max-w-3xl">
          {checkoutUpgrade && <div className="mb-2"><UpgradeRequiredBanner message={checkoutUpgrade.message} details={checkoutUpgrade.details} /></div>}
          {checkoutError && (
            <p role="alert" className="mb-2 rounded-xl bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700">
              {checkoutError}
            </p>
          )}
          <button
            type="button"
            disabled={!cart.length || checkingOut}
            onClick={() => void checkout()}
            className="flex min-h-16 w-full items-center justify-between rounded-2xl bg-emerald-600 px-6 text-white shadow-lg shadow-emerald-600/20 transition active:scale-[0.99] disabled:bg-slate-200 disabled:text-slate-400 disabled:shadow-none"
          >
            <span className="text-base font-black flex items-center gap-2">
              {checkingOut ? t('Generating Receipt…') : t('Pay & Checkout')}
              {isGstBill && <span className="text-xs bg-emerald-700 px-2 py-0.5 rounded-full font-bold">GST</span>}
            </span>
            <span className="text-2xl font-black tracking-tight font-mono">₹{grandTotal.toFixed(2)}</span>
          </button>
        </div>
      </div>

      {/* Self-Healing Barcode Link Modal */}
      {isLinkModalOpen && (
        <ModalBackdrop onClose={() => setIsLinkModalOpen(false)} className="fixed inset-0 z-50 grid place-items-center bg-slate-950/40 p-4">
          <section data-modal-regions data-modal-card className="w-full max-w-md rounded-[2rem] bg-white p-6 shadow-2xl space-y-5" role="dialog" aria-modal="true" aria-label="Link barcode">
            <div data-modal-header className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <LinkIcon className="h-6 w-6 text-amber-600" />
                <h2 className="text-xl font-black text-slate-900">Link Box Barcode</h2>
              </div>
              <button type="button" onClick={() => setIsLinkModalOpen(false)} className="grid h-10 w-10 place-items-center rounded-full bg-slate-100">
                <X className="h-5 w-5" />
              </button>
            </div>
<div data-modal-body>

            <p className="text-xs text-slate-500">
              Link barcode <strong className="font-mono text-slate-900">{unknownBarcode}</strong> to any product packing unit. Future scans will add this tier automatically!
            </p>

            <div className="space-y-3">
              <label className="block text-xs font-bold text-slate-700">
                Select Product
                <select
                  value={linkSelectedProductId}
                  onChange={(e) => {
                    const pid = e.target.value;
                    setLinkSelectedProductId(pid);
                    const prod = products.find((p) => p.productId === pid);
                    setLinkSelectedTierId(prod?.unitTiers?.find((tier) => tier.canLinkBarcode)?.id || '');
                  }}
                  className="mt-1 h-12 w-full rounded-xl bg-slate-100 px-3 text-sm font-semibold outline-none focus:ring-2 focus:ring-blue-500"
                >
                  {products.map((p) => (
                    <option key={p.productId} value={p.productId}>
                      {p.productName}
                    </option>
                  ))}
                </select>
              </label>

              {linkableTiers.length > 0 ? (
                <label className="block text-xs font-bold text-slate-700">
                  Select Unit Tier
                  <select
                    value={linkSelectedTierId}
                    onChange={(e) => setLinkSelectedTierId(e.target.value)}
                    className="mt-1 h-12 w-full rounded-xl bg-slate-100 px-3 text-sm font-semibold outline-none focus:ring-2 focus:ring-blue-500"
                  >
                    {linkableTiers.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.tierName} (Conversion: {t.conversionFactor} pcs) {t.barcode ? `[Existing: ${t.barcode}]` : ''}
                      </option>
                    ))}
                  </select>
                </label>
              ) : <p className="text-base text-slate-600">Set up this product’s packing units in Inventory before linking a barcode.</p>}
            </div>

            {linkError && <p className="rounded-xl bg-rose-50 p-2 text-xs font-semibold text-rose-700">{linkError}</p>}

            </div>
<button data-modal-footer
              type="button"
              disabled={isLinkingBarcode || !linkSelectedTierId}
              onClick={() => void handleLinkBarcode()}
              className="min-h-[48px] w-full rounded-2xl bg-blue-600 text-sm font-black text-white shadow-md active:bg-blue-700 disabled:opacity-50"
            >
              {isLinkingBarcode ? 'Linking Barcode…' : 'Save Barcode & Add to Cart'}
            </button>
          </section>
        </ModalBackdrop>
      )}

      {/* Advanced Drawer */}
      {advancedOpen && (
        <ModalBackdrop onClose={() => setAdvancedOpen(false)} className="fixed inset-0 z-50 flex items-end bg-slate-950/45 md:items-center md:justify-center md:p-4">
          <section data-modal-card className="max-h-[85dvh] w-full overflow-y-auto rounded-t-[2rem] bg-white p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] shadow-2xl md:max-w-xl md:rounded-2xl md:pb-5" role="dialog" aria-modal="true" aria-label="Advanced sale entry">
            <div className="mx-auto max-w-3xl space-y-6">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-sm font-medium text-slate-500">Optional Settings</p>
                  <h2 className="text-2xl font-black">Customer &amp; Tax</h2>
                </div>
                <button type="button" onClick={() => setAdvancedOpen(false)} className="grid h-11 w-11 place-items-center rounded-full bg-slate-100">
                  <ChevronDown className="h-6 w-6" />
                </button>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <label className="text-sm font-bold text-slate-700">
                  {t('Customer Name')}
                  <input
                    value={customerName}
                    onChange={(event) => setCustomerName(event.target.value)}
                    className="mt-2 h-13 w-full rounded-2xl bg-slate-100 px-4 text-base font-medium outline-none focus:ring-2 focus:ring-blue-500"
                    placeholder="Optional customer name"
                  />
                </label>
                <label className="text-sm font-bold text-slate-700">
                  Customer Phone (WhatsApp)
                  <input
                    maxLength={10}
                    pattern="[6-9][0-9]{9}"
                    value={customerPhone}
                    onChange={(event) => setCustomerPhone(event.target.value.replace(/\D/g, '').slice(0, 10))}
                    className="mt-2 h-13 w-full rounded-2xl bg-slate-100 px-4 text-base font-medium outline-none focus:ring-2 focus:ring-blue-500"
                    placeholder={t('10-digit mobile number')}
                    inputMode="tel"
                  />
                </label>
                <label className="text-sm font-bold text-slate-700">
                  Discount %
                  <input
                    type="number"
                    min="0"
                    max="100"
                    value={discountPercent || ''}
                    onChange={(event) => changeDiscount(Number(event.target.value))}
                    className="mt-2 h-13 w-full rounded-2xl bg-slate-100 px-4 text-base font-medium outline-none focus:ring-2 focus:ring-blue-500"
                    placeholder="0"
                  />
                </label>
              </div>

              {requiresCounterSecurity && retailerSubRole === 'cashier' && !isPinUnlocked && (
                <button
                  type="button"
                  onClick={() => promptOwnerPin('authorize discounts and customer Udhaar credit')}
                  className="w-full rounded-2xl bg-amber-50 px-4 py-3 text-sm font-bold text-amber-800"
                >
                  Owner PIN required for discounts and Udhaar
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setAdvancedOpen(false);
                  setIsAddProductOpen(true);
                }}
                className="flex min-h-14 w-full items-center justify-center gap-2 rounded-2xl bg-slate-100 text-base font-bold text-slate-800"
              >
                <Plus className="h-5 w-5" /> Add a new product
              </button>
              {onBackToOverview && (
                <button type="button" onClick={onBackToOverview} className="w-full py-3 text-sm font-semibold text-slate-500">
                  Back to overview
                </button>
              )}
            </div>
          </section>
        </ModalBackdrop>
      )}

      {/* Sale Complete Receipt Modal with 1-Tap Own-WhatsApp Share */}
      {activeReceipt && (
        <ModalBackdrop onClose={closeReceipt} className="fixed inset-0 z-50 grid place-items-center bg-slate-950/40 p-4 print:absolute print:block print:bg-white print:p-0">
          <style data-modal-card>{`@media print {
            body:has([data-pos-receipt]) * { visibility: hidden; }
            [data-pos-receipt], [data-pos-receipt] * { visibility: visible !important; }
          }`}</style>
          <section data-modal-regions data-modal-card data-pos-receipt className="w-full max-w-md rounded-[2.5rem] bg-white p-6 shadow-2xl max-h-[92vh] overflow-y-auto space-y-4 print:max-h-none print:max-w-none print:overflow-visible print:shadow-none" role="dialog" aria-modal="true" aria-label="Sale complete">
            <CheckCircle2 className="mx-auto h-12 w-12 text-emerald-600" />
            <h2 data-modal-header className="text-center text-2xl font-black text-slate-900">{t('Sale Complete')}</h2>
<div data-modal-body>
            <p className="text-center text-xs text-slate-500">
              {t('Bill')} <span className="font-mono font-bold text-slate-700">{activeReceipt.billNumber}</span> · {activeReceipt.offlineEventId
                ? t('Provisional receipt') : activeReceipt.isGstBill ? t('GST Tax Invoice') : t('Cash Memo')}
            </p>
            {activeReceipt.offlineEventId && <p role="status" className="rounded-lg bg-amber-50 p-2 text-base font-semibold text-amber-950">
              {activeReceipt.offlineConflict ? `Sync issue — ${activeReceipt.offlineConflict}` : t('Saved Offline — Auto-sync pending')}
            </p>}
            <p className="text-center text-5xl font-black tracking-tight text-slate-950 font-mono">
              ₹{activeReceipt.netAmount.toFixed(2)}
            </p>

            {/* Item Breakdown */}
            <div className="max-h-36 space-y-1.5 overflow-y-auto text-xs divide-y divide-slate-100 px-1 print:max-h-none print:overflow-visible">
              {activeReceipt.items.map((item, index) => (
                <div key={index} className="flex justify-between pt-1 text-slate-700">
                  <span className="truncate">
                    {item.productName} × {item.quantity} {item.unitName || ''}
                  </span>
                  <span className="font-bold font-mono">₹{item.subtotal.toFixed(2)}</span>
                </div>
              ))}
            </div>

            {/* 1-Tap WhatsApp Customer Sharing Box */}
            <div className="rounded-2xl bg-emerald-50 border border-emerald-200/80 p-4 space-y-3 print:hidden">
              <div className="flex items-center gap-2">
                <MessageCircle className="h-5 w-5 text-emerald-700 shrink-0" />
                <p className="text-xs font-black text-emerald-950 uppercase tracking-wider">{t('Send WhatsApp Bill (₹0 Cost)')}</p>
              </div>
              <input
                type="tel"
                value={receiptWhatsapp}
                onChange={(e) => setReceiptWhatsapp(e.target.value.replace(/\D/g, '').slice(0, 10))}
                aria-label="Customer WhatsApp number"
                aria-invalid={!validWhatsappPhone}
                inputMode="numeric"
                placeholder="10-digit Customer WhatsApp number"
                className="h-12 w-full rounded-xl bg-white border border-emerald-300 px-3 text-sm font-semibold outline-none focus:ring-2 focus:ring-emerald-500"
              />
              {!validWhatsappPhone && <p role="alert" className="text-sm text-rose-700">Enter a valid 10-digit mobile number.</p>}
              {(publicBillUrl || activeReceipt.offlineEventId) && validWhatsappPhone && <a
                href={`https://wa.me/${targetWhatsappPhone}?text=${encodeURIComponent(whatsappShareText)}`}
                target="_blank"
                rel="noopener noreferrer"
                className="flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-emerald-700 px-4 text-base font-bold text-white shadow-md active:bg-emerald-800"
              >
                <MessageCircle className="h-4 w-4" />
                <span>{t('Send Bill on My WhatsApp')}</span>
              </a>}
            </div>

            {/* Action Buttons: Copy Link, Print, Next Sale */}
            <div className="grid grid-cols-2 gap-2 text-xs print:hidden">
              <button
                type="button"
                disabled={!publicBillUrl}
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(publicBillUrl);
                    setCopiedLink(true);
                    setTimeout(() => setCopiedLink(false), 2500);
                  } catch {
                    window.prompt('Copy this bill link', publicBillUrl);
                  }
                }}
                className="min-h-12 rounded-xl bg-slate-100 font-bold text-slate-700 flex items-center justify-center gap-1.5 active:bg-slate-200"
              >
                {copiedLink ? <Check className="h-4 w-4 text-emerald-600" /> : <Copy className="h-4 w-4" />}
                <span>{copiedLink ? t('Copied Link!') : t('Copy Bill Link')}</span>
              </button>
              <button
                type="button"
                onClick={() => window.print()}
                className="min-h-12 rounded-xl bg-slate-100 font-bold text-slate-700 flex items-center justify-center gap-1.5 active:bg-slate-200"
              >
                <Printer className="h-4 w-4" />
                <span>{t('Print Receipt')}</span>
              </button>
            </div>

            </div>
<button data-modal-footer
              type="button"
              onClick={closeReceipt}
              className="min-h-[48px] w-full rounded-2xl bg-blue-600 text-sm font-black text-white shadow-md active:bg-blue-700 print:hidden"
            >
              {scanReturnTo ? t('Done & Return') : t('Next Sale')}
            </button>
          </section>
        </ModalBackdrop>
      )}

      {/* Add New Product Modal */}
      {isAddProductOpen && (
        <ModalBackdrop onClose={() => setIsAddProductOpen(false)} className="fixed inset-0 z-50 flex items-end bg-slate-950/40 sm:items-center sm:justify-center sm:p-4">
          <form data-modal-regions data-modal-card onSubmit={createProduct} className="max-h-[90vh] w-full overflow-y-auto rounded-t-[2rem] bg-white p-5 shadow-2xl sm:max-w-lg sm:rounded-[2rem]" role="dialog" aria-modal="true" aria-label="Add product">
            <div data-modal-header className="flex items-center justify-between">
              <div>
                <p className="text-sm text-slate-500">Inventory setup</p>
                <h2 className="text-2xl font-black">{t('Add Product')}</h2>
              </div>
              <button type="button" onClick={() => setIsAddProductOpen(false)} className="grid h-11 w-11 place-items-center rounded-full bg-slate-100">
                <X className="h-5 w-5" />
              </button>
            </div>
<div data-modal-body>
            <div className="mt-6 grid gap-4 sm:grid-cols-2">
              <label className="sm:col-span-2 text-sm font-bold text-slate-700">
                {t('Product name')}
                <input required value={newProduct.productName} onChange={(event) => setNewProduct((value) => ({ ...value, productName: event.target.value }))} className="mt-2 h-13 w-full rounded-2xl bg-slate-100 px-4 text-base outline-none focus:ring-2 focus:ring-blue-500" />
              </label>
              <label className="text-sm font-bold text-slate-700">
                {t('Barcode')}
                <input value={newProduct.barcode} onChange={(event) => setNewProduct((value) => ({ ...value, barcode: event.target.value }))} className="mt-2 h-13 w-full rounded-2xl bg-slate-100 px-4 text-base outline-none focus:ring-2 focus:ring-blue-500" />
              </label>
              <label className="text-sm font-bold text-slate-700">
                Brand
                <input value={newProduct.brandName} onChange={(event) => setNewProduct((value) => ({ ...value, brandName: event.target.value }))} className="mt-2 h-13 w-full rounded-2xl bg-slate-100 px-4 text-base outline-none focus:ring-2 focus:ring-blue-500" />
              </label>
              <label className="text-sm font-bold text-slate-700">
                Selling price
                <input required min="0.01" step="0.01" type="number" value={newProduct.sellingPrice || ''} onChange={(event) => setNewProduct((value) => ({ ...value, sellingPrice: Number(event.target.value) }))} className="mt-2 h-13 w-full rounded-2xl bg-slate-100 px-4 text-base outline-none focus:ring-2 focus:ring-blue-500" />
              </label>
              <label className="text-sm font-bold text-slate-700">
                Cost price
                <input min="0" step="0.01" type="number" value={newProduct.costPrice || ''} onChange={(event) => setNewProduct((value) => ({ ...value, costPrice: Number(event.target.value) }))} className="mt-2 h-13 w-full rounded-2xl bg-slate-100 px-4 text-base outline-none focus:ring-2 focus:ring-blue-500" />
              </label>
              <label className="text-sm font-bold text-slate-700">
                {t('Opening stock')}
                <input required min="0" type="number" value={newProduct.initialStock || ''} onChange={(event) => setNewProduct((value) => ({ ...value, initialStock: Number(event.target.value) }))} className="mt-2 h-13 w-full rounded-2xl bg-slate-100 px-4 text-base outline-none focus:ring-2 focus:ring-blue-500" />
              </label>
              <label className="text-sm font-bold text-slate-700">
                Low stock alert
                <input required min="1" type="number" value={newProduct.lowStockThreshold} onChange={(event) => setNewProduct((value) => ({ ...value, lowStockThreshold: Number(event.target.value) }))} className="mt-2 h-13 w-full rounded-2xl bg-slate-100 px-4 text-base outline-none focus:ring-2 focus:ring-blue-500" />
              </label>
            </div>
            {productFormError && <p className="mt-4 rounded-xl bg-rose-50 px-3 py-2 text-sm font-semibold text-rose-700">{productFormError}</p>}
            </div>
<button data-modal-footer disabled={isCreatingProduct} type="submit" className="mt-6 min-h-14 w-full rounded-2xl bg-blue-600 text-base font-bold text-white disabled:opacity-50">
              {isCreatingProduct ? 'Saving…' : 'Save Product'}
            </button>
          </form>
        </ModalBackdrop>
      )}
    </div>
  );
};
