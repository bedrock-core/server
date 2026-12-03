import { registerGeneratedInstallation } from '../installation';
import { installLoot } from './service';

/** @internal Builder provides the authored data before the pack's script runs. */
export function registerGeneratedPackLoot(namespace: string, serialized: string): void {
  registerGeneratedInstallation(namespace, 'core:loot', installLoot(serialized));
}
