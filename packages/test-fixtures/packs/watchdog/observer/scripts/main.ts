import * as GameTest from '@minecraft/server-gametest';
import { startWatchdogProbe } from '../../../../src/capabilities/watchdog';

startWatchdogProbe('observer');

GameTest.register('watchdog', 'ready', test => test.succeed()).structureName('core:empty').tag('watchdog_fixture').batch('watchdog_fixture');
