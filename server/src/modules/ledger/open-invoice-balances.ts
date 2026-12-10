import { Prisma } from '@prisma/client';

type InvoiceBalance = { id: string; orderId: string; issuedAt: Date; totalInvoiceAmount: Prisma.Decimal; status: string };
type LedgerCredit = { amount: Prisma.Decimal; orderId: string | null; notes: string | null; sourceEventKey: string };

export function allocateOpenInvoiceBalances<T extends InvoiceBalance>(invoices: readonly T[], credits: readonly LedgerCredit[]) {
  const documents = invoices.filter((invoice) =>
    !['paid', 'void', 'cancelled', 'credited', 'reversed'].includes(invoice.status.toLowerCase()),
  ).sort((a, b) => a.issuedAt.getTime() - b.issuedAt.getTime() || a.id.localeCompare(b.id))
    .map((invoice) => ({ invoice, balance: invoice.totalInvoiceAmount }));
  const byOrderId = new Map(documents.map((document) => [document.invoice.orderId, document]));
  let fifoIndex = 0;
  for (const credit of credits) {
    if (credit.sourceEventKey.startsWith('escrow-release:') || credit.notes?.includes('Escrow Released:')) continue;
    let unapplied = credit.amount;
    const linked = credit.orderId ? byOrderId.get(credit.orderId) : undefined;
    if (linked?.balance.gt(0)) {
      const applied = Prisma.Decimal.min(linked.balance, unapplied);
      linked.balance = linked.balance.minus(applied);
      unapplied = unapplied.minus(applied);
    }
    while (unapplied.gt(0) && fifoIndex < documents.length) {
      const document = documents[fifoIndex];
      if (document.balance.gt(0)) {
        const applied = Prisma.Decimal.min(document.balance, unapplied);
        document.balance = document.balance.minus(applied);
        unapplied = unapplied.minus(applied);
      }
      if (document.balance.lte(0)) fifoIndex++;
    }
  }
  return documents.filter((document) => document.balance.gt(0));
}
