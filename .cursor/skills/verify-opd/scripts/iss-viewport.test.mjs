import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as drive from './drive.mjs';
import { parseViewportOverride } from './webkit-devices.mjs';

const tablet = 'ipad-pro-11';
const size = '820x1180';

test('the ISS drive creates the 820 by 1180 iPad viewport', () => {
  let selected;
  assert.doesNotThrow(() => { selected = drive.driveViewport(['iss'], tablet, size); });
  assert.deepEqual(selected, { width: 820, height: 1180, raw: size });
});

test('the ISS size remains unavailable to other drives and combined passes', () => {
  for (const features of [['map'], ['all'], ['iss', 'map'], []]) {
    assert.throws(() => drive.driveViewport(features, tablet, size), /834x1210 or 1210x834/);
  }
  assert.throws(() => parseViewportOverride(tablet, size), /834x1210 or 1210x834/);
});

test('the ISS size only extends the intended iPad profile', () => {
  for (const surface of ['desktop', 'iphone-13', 'ipad-3']) {
    assert.throws(() => drive.driveViewport(['iss'], surface, size), /OPD_VERIFY_VIEWPORT requires/);
  }
  assert.throws(() => drive.driveViewport(['iss'], tablet, '1180x820'), /834x1210 or 1210x834/);
  for (const control of ['834x1210', '1210x834', '']) {
    assert.deepEqual(drive.driveViewport(['iss'], tablet, control), parseViewportOverride(tablet, control));
  }
});
