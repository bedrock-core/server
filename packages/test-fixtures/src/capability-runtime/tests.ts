import * as GameTest from '@minecraft/server-gametest';
import { CONTROLLER, CONTROL, KEY, start, wait } from './service';

const { core, primary, other, alternate } = start('controller');
let queue = Promise.resolve();

async function until(predicate: () => boolean, message: string): Promise<void> {
  for (let i = 0; i < 120; i++) {
    if (predicate()) { return; }

    await wait(1);
  }

  throw new Error(message);
}

async function control<T = unknown>(addon: string, value: object): Promise<T> {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Controlled physical fixture helpers, not the public service wire.
  return await core.capabilities.node.rpc.request(`capability_${addon}`, CONTROL, value) as T;
}

async function rejects(action: Promise<unknown>, contains: string): Promise<void> {
  try { await action; } catch (error) {
    if (!String(error).includes(contains)) { throw error; }

    return;
  }

  throw new Error(`expected rejection containing ${contains}`);
}

function register(name: string, action: (test: GameTest.Test) => Promise<void>): void {
  GameTest.register('capability_runtime', name, (test) => {
    queue = queue.then(async () => {
      try {
        await action(test);
        console.warn(`CAPABILITY_RUNTIME ${JSON.stringify({ test: name, passed: true })}`);
        test.succeed();
      } catch (error) { test.fail(String(error)); }
    });
  }).structureName('core:empty').tag('capability_runtime').batch('capability_runtime').maxTicks(3000);
}

register('compatible_election_and_physical_realms', async (test) => {
  await until(() => primary.coordinator.get()?.addon === 'capability_b', 'primary coordinator did not settle');
  await until(() => other?.coordinator.get()?.addon === 'capability_a' && alternate?.coordinator.get()?.addon === 'capability_c', 'contract/profile selection did not settle');
  const info = await Promise.all(['a', 'b', 'c'].map(role => control<{ realm: string; incarnation: string }>(role, { op: 'info' })));

  test.assert(info.map(value => value.realm).join(',') === 'a,b,c', 'physical pack globals must be isolated');
  test.assert(new Set(info.map(value => value.incarnation)).size === 3, 'workers require distinct transport incarnations');
  test.assert(primary.providers.get().length === 3, 'only compatible providers must be listed');
});

register('default_worker_commands_and_local_mirror', async (test) => {
  const token = await primary.create('default');

  test.assert(token.worker.addon === 'capability_b', 'execution must belong to the elected provider');
  const id = primary.commandId();

  test.assert(await primary.request('default', { amount: 7, delay: 0 }, { id }) === 7, 'command result');
  test.assert(await primary.request('default', { amount: 7, delay: 0 }, { id }) === 7, 'retry must not apply twice');
  await rejects(primary.request('default', { amount: 99, delay: 0 }, { id }), 'different payload');
  const skipped = primary.commandId();

  test.assert(await primary.request('default', { amount: 0, delay: 0 }) === 7, 'failed retry must preserve worker state');
  await rejects(primary.request('default', { amount: 1, delay: 0 }, { id: skipped }), 'stale');
  await until(() => primary.state('default').get()?.snapshot.value === 7, 'snapshot did not replicate');
  test.assert(primary.state('default').get()!.snapshot.ticks > 0, 'assigned worker must tick locally');
  await primary.close('default');
});

register('shared_owner_and_stale_generation', async (test) => {
  const original = await primary.create('renewed');
  const other = await primary.create('independent');

  test.assert(original.worker.addon === 'capability_b' && other.worker.addon === 'capability_b', 'all units must use the elected provider');
  await primary.request('renewed', { amount: 11, delay: 0 });
  test.assert(await primary.request('independent', { amount: 2, delay: 0 }) === 2, 'logical units retain independent state');
  await primary.close('renewed');
  const replacement = await primary.create('renewed');

  test.assert(replacement.generation > original.generation, 'new allocations require new generations');
  await rejects(core.capabilities.node.rpc.request(original.worker.addon, 'core:capability/2', { capability: KEY, sender: { addon: CONTROLLER, incarnation: core.capabilities.node.bus.instanceId }, op: 'command', assignment: original, command: { amount: 100, delay: 0 }, id: primary.commandId() }), 'retired');
  test.assert(await primary.request('renewed', { amount: 1, delay: 0 }) === 1, 'stale command must not mutate the replacement');
  await primary.close('renewed');
  await primary.close('independent');
});

register('bounded_payloads_and_input_guards', async (test) => {
  await rejects(primary.create('oversized', { value: 0, ticks: 0, padding: '🌎'.repeat(10000) }), 'byte budget');
  await primary.create('guard');
  await rejects(primary.request('guard', { amount: NaN, delay: 0 }), 'finite JSON');
  test.assert(await primary.request('guard', { amount: 2, delay: 0 }) === 2, 'rejected payload must have no effects');
  await rejects(primary.request('guard', { amount: -999, delay: 0 }), 'application rejected');
  await until(() => primary.state('guard').get()?.paused === true, 'application error must pause its worker');
  await primary.close('guard');
});

register('chunked_unicode_checkpoint_and_publication', async (test) => {
  const padding = '🌎'.repeat(3000);

  await primary.create('large', { value: 31, ticks: 0, padding });
  await until(() => primary.state('large').get()?.snapshot.padding === padding, 'large checkpoint did not settle');
  test.assert(primary.state('large').get()!.snapshot.padding === padding, 'chunked checkpoint must preserve Unicode');
  test.assert(await primary.request('large', { amount: 1, delay: 0 }) === 32, 'checkpoint value must continue on target');
  await primary.close('large');
});

register('timeout_retry_deduplicates_remote_execution', async (test) => {
  await primary.create('timeout');
  const id = primary.commandId();

  await rejects(primary.request('timeout', { amount: 4, delay: 8 }, { id, timeoutTicks: 3 }), 'timed out');
  await wait(14);
  test.assert(await primary.request('timeout', { amount: 4, delay: 8 }, { id }) === 4, 'timed-out execution must not repeat');
  await primary.close('timeout');
});

register('owner_withdrawal_requires_explicit_rebuild', async (test) => {
  await primary.create('rebuild');
  await primary.request('rebuild', { amount: 21, delay: 0 });
  const before = primary.coordinator.get()!;

  await control('b', { op: 'withdraw' });
  await until(() => primary.coordinator.get()?.addon === 'capability_c' && primary.recoverable.get().some(token => token.unit === 'rebuild'), 'elected owner recovery inventory missing');
  test.assert(primary.coordinator.get()!.term > before.term, 'new owner requires a new term');
  await rejects(primary.request('rebuild', { amount: 1, delay: 0 }), 'paused');
  await rejects(control('c', { op: 'recover', unit: 'rebuild', policy: 'adopt' }), 'unavailable');
  await control('c', { op: 'recover', unit: 'rebuild', policy: 'rebuild', checkpoint: { value: 21, ticks: 0, padding: '' } });
  await until(() => primary.assignments.get().some(token => token.unit === 'rebuild'), 'rebuilt assignment missing');
  test.assert(await primary.request('rebuild', { amount: 1, delay: 0 }) === 22, 'explicit rebuild uses the supplied state');
  await primary.close('rebuild');
});

register('standby_withdrawal_keeps_elected_work_active', async (test) => {
  const token = await primary.create('stable');

  await primary.request('stable', { amount: 9, delay: 0 });
  await control('a', { op: 'withdraw' });
  await wait(20);
  test.assert(primary.assignments.get().some(value => value.unit === token.unit && value.generation === token.generation), 'standby withdrawal must retain the active assignment');
  test.assert(await primary.request('stable', { amount: 2, delay: 0 }) === 11, 'the elected provider continues the work');
  await primary.close('stable');
});

register('teardown_releases_workers_and_missing_provider', async (test) => {
  await wait(10);
  await control('c', { op: 'withdraw' });
  await until(() => primary.status.get() === 'unavailable', 'missing provider must be unavailable');
  const info = await Promise.all(['a', 'b', 'c'].map(role => control<{ created: number; stopped: number }>(role, { op: 'info' })));

  test.assert(info.every(value => value.created === value.stopped), 'every worker allocation must be released');
  core.stop();
  test.assert(primary.status.get() === 'stopped', 'Runtime.stop must dispose capability declarations');
});
