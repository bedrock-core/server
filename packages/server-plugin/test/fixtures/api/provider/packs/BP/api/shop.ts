import { observable } from '@bedrock-core/observable';
import { Price } from './values.ts';
import type { Order } from './types.ts';

const market = observable<string>('main');
const privateRate = 1729;

export const trading = {
  market,
  async quote(order: Order, confirm: (price: Price) => Promise<boolean>): Promise<Price> {
    const price = new Price(order.quantity * privateRate);

    if (!await confirm(price)) {
      throw new Error('Trade declined');
    }

    return price;
  },
};
