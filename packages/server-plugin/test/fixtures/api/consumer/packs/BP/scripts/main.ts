import { trading } from '@fixture/trading';
import { Price } from '@fixture/trading/values';
import type { Order } from '@fixture/trading/types';

const order: Order = { item: 'minecraft:emerald', quantity: 2 };

export function requestQuote(): Promise<Price> {
  return trading.quote(order, async price => price instanceof Price);
}
