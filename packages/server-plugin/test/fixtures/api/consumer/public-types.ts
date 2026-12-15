import { trading } from '@fixture/trading';
import { Price } from '@fixture/trading/values';

const market: string | undefined = trading.market.get();
void market;

// @ts-expect-error The API client exposes readonly state.
trading.market.set('other');
// @ts-expect-error The shared value keeps its constructor type.
new Price('17');
