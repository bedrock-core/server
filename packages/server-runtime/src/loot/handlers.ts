import { world, type Entity, type ItemStack, type Vector3 } from '@minecraft/server';
import { isRecord } from '../guards';
import type { Runtime } from '../runtime';
import type { InstallationLifetime } from '../library';
import type { HandlerRouter, LootExtensions } from './compile';
import { lootTransferName, lootTransferSlots } from './contract';
import { lootId, someLootNode, type LootContext, type LootRecord, type PublishedLoot } from './data';
import { siteOf, synchronousRolls, type Result } from './evaluation';

const moduleId = 'core:loot/handlers/v1';

type Kind = 'condition' | 'function';
interface Reply { accepted: boolean; item?: ItemStack }

/** Dispatch at the document owner's declared dependency boundary, even when another pack coordinates the roll. */
export function routeHandlers(runtime: Runtime, lifetime: InstallationLifetime, handlers: () => LootExtensions, published: () => readonly PublishedLoot[]): HandlerRouter {
  const current = runtime.id;
  const channel = runtime.capabilities;
  let stopped = false;
  const transfers = new Set<Entity>();
  const publishedCalls = new WeakMap<PublishedLoot, Set<string>>();

  lifetime.defer(() => {
    stopped = true;

    for (const entity of transfers) { if (entity.isValid) { entity.remove(); } }

    transfers.clear();
  });

  function providerOf(author: string, node: LootRecord, kind: Kind): string {
    const id = node[kind];

    if (!lootId(id)) { throw new Error('Invalid loot handler ID'); }

    const provider = id.split(':')[0];
    const manifest = author === current ? runtime.manifest : runtime.registry.get(author)?.manifest;

    if (provider !== author && !manifest?.dependencies?.some(entry => entry.namespace === provider)) {
      throw new Error(`Loot handler '${id}' requires '${provider}' in the manifest dependencies of '${author}'`);
    }

    return provider;
  }

  function condition(node: LootRecord, context: LootContext): boolean {
    const factory = handlers().conditions?.[String(node.condition)];

    if (!factory) { throw new Error(`unknown loot condition ${node.condition} in '${current}'`); }

    return factory(node)(context) === true;
  }

  function transform(node: LootRecord, item: ItemStack, context: LootContext): ItemStack | undefined {
    const factory = handlers().functions?.[String(node.function)];

    if (!factory) { throw new Error(`unknown loot function ${node.function} in '${current}'`); }

    return factory(node)(item, context);
  }

  lifetime.defer(channel.node.rpc.onRequest(moduleId, (request, from) => {
    if (!isRecord(request) || request.targetInstance !== channel.self.incarnation || typeof request.senderInstance !== 'string' || !channel.live({ addon: from, incarnation: request.senderInstance })) {
      throw new Error('Loot handler caller is unavailable');
    }

    const { author, kind, node, transfer } = request;

    if (typeof author !== 'string' || (kind !== 'condition' && kind !== 'function') || !isRecord(node) || !isRecord(request.context)
      || (transfer !== undefined && typeof transfer !== 'string') || providerOf(author, node, kind) !== current) { throw new Error('Invalid loot handler request'); }

    if (author !== from) {
      const payload = JSON.stringify(node);
      const key = author + '/' + kind + '/' + payload;
      const found = published().some((bundle) => {
        const known = publishedCalls.get(bundle);

        if (known?.has(key)) { return true; }

        const matches = Object.values(bundle).some(records => records.some(record =>
          record.id.startsWith(author + ':') && someLootNode(record, entry => entry[kind] !== undefined && JSON.stringify(entry) === payload)));

        if (matches) {
          if (known) { known.add(key); } else { publishedCalls.set(bundle, new Set([key])); }
        }

        return matches;
      });

      if (!found) { throw new Error(`Unpublished loot handler payload from '${author}'`); }
    }

    const entity = transfer && world.getEntity(transfer);

    if (transfer && (!entity || entity.typeId !== current + ':' + lootTransferName)) { throw new Error('Loot transfer is unavailable'); }

    const slots = entity ? entity.getComponent('inventory')?.container : undefined;
    const tool = slots?.getItem(lootTransferSlots.tool);
    const context = tool ? { ...request.context, tool } : request.context;

    if (kind === 'condition') { return condition(node, context); }

    const input = slots?.getItem(lootTransferSlots.item);

    if (!slots || !input) { throw new Error('Missing selected loot stack'); }

    slots.setItem(lootTransferSlots.item, transform(node, input, context));

    return true;
  }));

  function request(author: string, kind: Kind, provider: string, node: LootRecord, context: LootContext, item?: ItemStack): Promise<Reply> {
    if (synchronousRolls.has(context)) { throw new Error(`Use loot.rollAsync() for remote handler '${node[kind]}'`); }

    const { tool, ...snapshot } = context;

    return send();

    async function send(): Promise<Reply> {
      let transfer: Entity | undefined;

      try {
        const peer = await runtime.registry.whenRegistered(provider);

        if (stopped) { throw new Error('Loot service stopped'); }

        if (item || tool) {
          const site = siteOf(context);
          const dimension = site?.dimension ?? world.getDimension(context.dimension ?? 'overworld');
          const location = site?.location ?? context.origin ?? dimension.getPlayers()[0]?.location ?? world.getDefaultSpawnLocation();

          // The transfer entity ID is provided by the installed add-on at runtime.
          const spawner = dimension as { spawnEntity(id: `${string}:${typeof lootTransferName}`, location: Vector3): Entity };

          transfer = spawner.spawnEntity(`${provider}:${lootTransferName}`, location);
          transfers.add(transfer);
          const slots = transfer.getComponent('inventory')?.container;

          if (!slots) { throw new Error('Missing native loot transfer inventory'); }

          if (item) { slots.setItem(lootTransferSlots.item, item); }

          if (tool) { slots.setItem(lootTransferSlots.tool, tool); }
        }

        const accepted = await channel.node.rpc.request(provider, moduleId, {
          author, kind, node, context: snapshot, transfer: transfer?.id, senderInstance: channel.self.incarnation, targetInstance: peer.instanceId,
        }, { instanceId: peer.instanceId });

        if (typeof accepted !== 'boolean') { throw new Error('Invalid loot handler response'); }

        if (transfer && !transfer.isValid) { throw new Error('Loot transfer expired'); }

        const slots = transfer?.getComponent('inventory')?.container;

        if (item && !slots) { throw new Error('Loot transfer inventory is unavailable'); }

        return { accepted, item: item && slots?.getItem(lootTransferSlots.item) };
      } finally {
        if (transfer) {
          transfers.delete(transfer);

          if (transfer.isValid) { transfer.remove(); }
        }
      }
    }
  }

  return {
    condition(author, node, context): Result<boolean> {
      const provider = providerOf(author, node, 'condition');

      return provider === current ? condition(node, context) : request(author, 'condition', provider, node, context).then(result => result.accepted);
    },
    transform(author, node, item, context): Result<ItemStack | undefined> {
      const provider = providerOf(author, node, 'function');

      return provider === current ? transform(node, item, context) : request(author, 'function', provider, node, context, item).then(result => result.item);
    },
  };
}
