import { Prisma } from '@prisma/client';

type QuantityLine = { quantity: number; dispatchedQuantity: number; backorderQuantity: number };
type PricedLine = QuantityLine & { finalUnitPrice: Prisma.Decimal | null; quotedUnitPrice: Prisma.Decimal | null };

export function deliverableQuantity(line: QuantityLine) {
  return line.dispatchedQuantity > 0 || line.backorderQuantity > 0 ? line.dispatchedQuantity : line.quantity;
}

export function packFactor(line: { quantity: number; baseUnitQuantity: number | null }) {
  return Math.max(1, Math.round((line.baseUnitQuantity ?? line.quantity) / Math.max(1, line.quantity)));
}

export function dispatchedSubtotal(lines: PricedLine[], discount: Prisma.Decimal) {
  let original = new Prisma.Decimal(0);
  let shipped = new Prisma.Decimal(0);
  for (const line of lines) {
    const price = line.finalUnitPrice ?? line.quotedUnitPrice ?? new Prisma.Decimal(0);
    original = original.plus(price.mul(line.quantity));
    shipped = shipped.plus(price.mul(deliverableQuantity(line)));
  }
  const allocated = original.gt(0) ? discount.mul(shipped).div(original).toDecimalPlaces(2) : new Prisma.Decimal(0);
  return Prisma.Decimal.max(0, shipped.minus(allocated)).toDecimalPlaces(2);
}

export function dispatchedFraction(lines: PricedLine[]) {
  const before = dispatchedSubtotal(lines.map((line) => ({
    ...line, dispatchedQuantity: line.quantity, backorderQuantity: 0,
  })), new Prisma.Decimal(0));
  return before.gt(0) ? dispatchedSubtotal(lines, new Prisma.Decimal(0)).div(before) : new Prisma.Decimal(0);
}
