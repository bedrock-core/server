import { core, registerModule } from '@bedrock-core/server-runtime';
import { catalog } from '../api';
import manifest from '../manifest.json';

core.register({ manifest, catalog: registerModule(catalog) });
