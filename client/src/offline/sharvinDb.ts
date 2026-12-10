import Dexie, { type Table } from 'dexie';
import type { ExtraLanguage, LanguagePack } from '../i18n/languagePacks';
import type { PosProduct, SaleReceipt } from '../modules/pos/types';
import type { DriverPortalDetailsResponse, HandoverVerificationResult, LineItemInspectionPayload } from '../modules/delivery/types';

export type EventType = 'pos_sale' | 'cart_add_item' | 'cart_update_qty' | 'stock_adjust';
export type OfflineStatus = 'pending' | 'syncing' | 'applied' | 'conflict';
export type SyncResult = Partial<Pick<SaleReceipt, 'billNumber' | 'saleId' | 'saleDate' | 'totalAmount' | 'discountAmount' |
  'taxAmount' | 'netAmount' | 'cgstAmount' | 'sgstAmount'>> & { publicBillToken?: string | null };
export interface CatalogEntry extends PosProduct { id: string; tenantId: string }
export interface OutboxEvent {
  localId?: number; clientEventId: string; tenantId: string; clientTimestamp: string; eventType: EventType;
  status: OfflineStatus; payload?: object; receipt?: SaleReceipt; result?: SyncResult; errorMessage?: string; syncedAt?: string;
}
export type DriverAction =
  | { actionType: 'location'; payload: { latitude: number; longitude: number; speed?: number } }
  | { actionType: 'milestone'; payload: { milestone: string; hubName?: string; notes?: string } }
  | { actionType: 'verify-otp'; payload: { otpCode: string; damagedQuantity?: number; lineItemInspections?: LineItemInspectionPayload[];
      notes?: string; deliveryProofImageUrl?: string } };
export type DriverQueueRow = {
  localId?: number; eventId: string; token: string; clientTimestamp: string; status: 'pending' | 'applied' | 'conflict';
  actionType: DriverAction['actionType']; action?: DriverAction; errorMessage?: string; result?: HandoverVerificationResult;
};
type DriverSnapshot = { token: string; data: DriverPortalDetailsResponse; cachedAt: number };

class SharvinDb extends Dexie {
  catalogCache!: Table<CatalogEntry, string>;
  outboxEvents!: Table<OutboxEvent, number>;
  driverSnapshot!: Table<DriverSnapshot, string>;
  driverOutbox!: Table<DriverQueueRow, number>;
  languagePacks!: Table<LanguagePack, ExtraLanguage>;
  constructor() {
    super('sharvin_offline');
    this.version(1).stores({
      catalogCache: 'id,tenantId,productId,barcode',
      outboxEvents: '++localId,&clientEventId,tenantId,eventType,clientTimestamp,status',
      driverSnapshot: 'token',
      driverOutbox: '++localId,&eventId,token,actionType,clientTimestamp,status',
    });
    this.version(2).stores({ languagePacks: '&code, name, nativeName, downloadedAt, version' });
  }
}

export const sharvinDb = new SharvinDb();

export async function clearTenantOfflineData(tenantId: string) {
  await sharvinDb.transaction('rw', sharvinDb.catalogCache, sharvinDb.outboxEvents, async () => {
    await sharvinDb.catalogCache.where('tenantId').equals(tenantId).delete();
    await sharvinDb.outboxEvents.where('tenantId').equals(tenantId).and((row) => row.status === 'applied').delete();
  });
}
