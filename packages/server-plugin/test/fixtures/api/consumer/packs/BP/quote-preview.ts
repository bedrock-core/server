import { trading } from '@fixture/trading';
import manifest from '@fixture/trading/manifest.json';
import { Price } from '@fixture/trading/values';

export default {
  owner: manifest.namespace,
  quoteAvailable: typeof trading.quote === 'function',
  previewPrice: Price.codec.decode(17).coins,
};
