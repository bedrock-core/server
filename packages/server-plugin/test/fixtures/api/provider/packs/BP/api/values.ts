import type { Codec } from '@bedrock-core/server-runtime/api';

export class Price {
  static readonly codec: Codec<Price, number> = {
    encode: price => price.coins,
    decode: coins => new Price(coins),
  };

  readonly coins: number;

  constructor(coins: number) {
    this.coins = coins;
  }
}
