// Table test for the start decision.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, newEpisode, NO_CABLE, CHARGER_OFFLINE, type Episode } from '../src/decide.ts';

const CONNECTED = 'Ready to charge';
const run = (steps: [number, string][], ep: Episode = newEpisode()) => [steps.map(([now, s]) => decide(s, ep, now, 120, 300)), ep] as const;
const started = () => { const [, ep] = run([[0, CONNECTED], [120, CONNECTED]]); ep.startAttempted = true; return ep; };

test('no car stays idle', () => assert.deepEqual(run([[0, NO_CABLE], [500, NO_CABLE]])[0], ['idle', 'idle']));
test('start waits for a stable connection', () => assert.deepEqual(run([[0, CONNECTED], [119, CONNECTED], [120, CONNECTED]])[0], ['idle', 'idle', 'start']));
test('any unknown status counts as connected', () => assert.equal(run([[0, 'Something new'], [120, 'Something new']])[0][1], 'start'));
test('one start per plug-in', () => assert.deepEqual(run([[200, CONNECTED]], started())[0], ['idle']));
test('failed start retries after backoff', () => {
  const [, ep] = run([[0, CONNECTED], [120, CONNECTED]]);
  ep.nextAttemptAt = 720;
  assert.deepEqual(run([[719, CONNECTED], [720, CONNECTED]], ep)[0], ['idle', 'start']);
});
test('brief no-cable flicker keeps the episode', () => assert.deepEqual(run([[130, NO_CABLE], [140, CONNECTED], [500, CONNECTED]], started())[0], ['idle', 'idle', 'idle']));
test('sustained unplug re-arms', () => assert.deepEqual(run([[130, NO_CABLE], [430, NO_CABLE], [500, CONNECTED], [620, CONNECTED]], started())[0], ['idle', 'unplugged', 'idle', 'start']));
test('charger offline is neither car nor unplug', () => {
  assert.deepEqual(run([[0, CHARGER_OFFLINE], [500, CHARGER_OFFLINE]])[0], ['idle', 'idle']);
  assert.deepEqual(run([[130, CHARGER_OFFLINE], [900, CHARGER_OFFLINE], [910, CONNECTED]], started())[0], ['idle', 'idle', 'idle']);
});
test('unplug while not looking re-arms the next plug-in', () => {
  const ep = newEpisode(); ep.startAttempted = true;
  assert.deepEqual(run([[0, NO_CABLE], [10, CONNECTED], [130, CONNECTED]], ep)[0], ['idle', 'idle', 'start']);
});
