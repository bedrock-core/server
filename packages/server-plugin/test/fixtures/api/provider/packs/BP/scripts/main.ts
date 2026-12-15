import { core, registerModule } from '@bedrock-core/server-runtime';
import { trading } from '../api/shop.ts';
import manifest from '../manifest.json';

core.register({ manifest, trading: registerModule(trading) });
