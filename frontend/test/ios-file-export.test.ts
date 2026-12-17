import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createBrowserHost } from '../src/host/browser';
import { installHost } from '../src/host/facade';
import { bindFileExport } from '../src/host/file-export';
import type { FileExport, FileExportPort, Host } from '../src/host/types';
import { buildJsonIoSection } from '../src/profile-crud';
import { createDefaultProfile, saveProfile } from '../src/profile';
import { parseProfileImport } from '../src/profile-json-io';
import { renderLookupTab } from '../src/photo-lookup';
import { buildKml, kmlFilename, type LookupResult } from '../src/kml';
import type { Track } from '../src/types';

const sample = 'fixture';
const [line1, line2] = readFileSync('../tests/fixtures/iss-2026-11-14.tle', 'utf8').trim().split(/\r?\n/).slice(-2);
const track: Track = {
  tle: { line1: line1!, line2: line2! },
  tle_epoch: '2026-11-14T07:16:30.203040Z', tle_age_hours: 1, tle_freshness_factor: 1,
  iss_polynomial: { start: '2026-11-14T07:00:00Z', duration_seconds: 7200,
    lat_coeffs: [], lon_coeffs: [], polynomial_order: 1 },
};

function scope() {
  const profile = createDefaultProfile(sample);
  profile.distanceThresholdKm = 300;
  return { kind: 'account' as const, revision: 'current', profile };
}

function bridge(save: FileExportPort['save'] = async () => 'saved', active: FileExportPort['scope'] = scope()) {
  const calls: FileExport[] = [];
  const port = { scope: active, save(file: FileExport) { calls.push(file); return save(file); } };
  const host: Host = { ...createBrowserHost(), kind: 'ios', capabilities: new Set(['file-export.v1']), fileExport: port };
  installHost(host);
  return { host, port, calls };
}

function mount(kind: FileExport['kind']) {
  let lookup: LookupResult | undefined;
  if (kind === 'profile-json') {
    document.body.append(buildJsonIoSection(sample));
  } else {
    document.body.innerHTML = '<input id="lookup-input" value="2026-11-14T08:00:00Z">' +
      '<button id="lookup-resolve"></button><div id="lookup-dropzone"></div>' +
      '<button id="lookup-file-btn"></button><input id="lookup-file-input" type="file"><div id="lookup-result"></div>';
    renderLookupTab(document.body, () => track, result => { lookup = result; });
    document.querySelector<HTMLButtonElement>('#lookup-resolve')!.click();
    expect(lookup).toBeDefined();
  }
  const selector = kind === 'profile-json' ? '#profile-export-btn' : '.lookup-actions button:nth-child(2)';
  const button = document.querySelector<HTMLButtonElement>(selector)!;
  const status = () => button.parentElement!.querySelector('[role="status"]')?.textContent;
  return { button, status, lookup };
}

beforeEach(() => {
  saveProfile(createDefaultProfile(sample));
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fixture');
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  document.body.replaceChildren();
  installHost(createBrowserHost());
});

for (const kind of ['profile-json', 'photo-lookup-kml'] as const) {
  describe(kind, () => {
    it('sends only the intended file and reports saved after completion', async () => {
      let finish!: () => void;
      const pending = new Promise<'saved'>(resolve => { finish = () => resolve('saved'); });
      const { calls } = bridge(() => pending);
      const { button, status, lookup } = mount(kind);
      button.click();
      button.click();
      expect(calls.length).toBe(1);
      expect(button.disabled).toBe(true);
      expect(status()).toBe('');
      expect(URL.createObjectURL).not.toHaveBeenCalled();
      const file = calls[0]!;
      expect(Object.keys(file).sort()).toEqual(['contents', 'kind', 'suggestedBasename']);
      expect(file.kind).toBe(kind);
      if (kind === 'profile-json') {
        expect(file.suggestedBasename).toBe('snap-profile.json');
        const parsed = parseProfileImport(file.contents);
        expect(parsed.ok && parsed.profile.distanceThresholdKm).toBe(300);
        expect(parsed.ok && parsed.profile.name === sample).toBe(true);
      } else {
        expect(file.suggestedBasename === kmlFilename(lookup!)).toBe(true);
        expect(file.contents === buildKml(lookup!)).toBe(true);
      }
      finish();
      await pending;
      expect(status()).toBe('File saved.');
      expect(button.disabled).toBe(false);
    });

    it('reports cancellation without claiming a save', async () => {
      bridge(async () => 'cancelled');
      const { button, status } = mount(kind);
      button.click();
      await Promise.resolve();
      expect(status()).toBe('Export cancelled.');
      expect(button.disabled).toBe(false);
      expect(URL.createObjectURL).not.toHaveBeenCalled();
    });

    it('keeps a write failure generic and permits a retry', async () => {
      let attempts = 0;
      bridge(async () => {
        if (++attempts === 1) throw new Error('private detail');
        return 'saved';
      });
      const { button, status } = mount(kind);
      button.click();
      await Promise.resolve();
      expect(status()).toBe('Could not save file.');
      expect(button.disabled).toBe(false);
      button.click();
      await Promise.resolve();
      expect(status()).toBe('File saved.');
      expect(URL.createObjectURL).not.toHaveBeenCalled();
    });

    it.each(['capability', 'bridge'] as const)('blocks missing %s without a browser fallback', missing => {
      const { host, calls } = bridge();
      installHost(missing === 'bridge' ? { ...host, fileExport: undefined } : { ...host, capabilities: new Set() });
      const { button, status } = mount(kind);
      button.click();
      expect(calls.length).toBe(0);
      expect(URL.createObjectURL).not.toHaveBeenCalled();
      expect(status()).toBe('Export unavailable.');
    });

    it('drops results after the document changes', async () => {
      const { calls } = bridge();
      const { button, status } = mount(kind);
      button.click();
      expect(calls.length).toBe(1);
      bridge();
      await Promise.resolve();
      expect(status()).toBe('');
    });

    it('does not dispatch a detached control', () => {
      const { calls } = bridge();
      const { button } = mount(kind);
      button.remove();
      button.click();
      expect(calls.length).toBe(0);
    });

    it('preserves the browser anchor download', () => {
      const { button } = mount(kind);
      button.click();
      expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(1);
      expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    });
  });
}

it('rejects a mismatched or unverified profile despite a valid browser mirror', () => {
  for (const active of [{kind: 'public'} as const, { ...scope(), revision: '' },
    { ...scope(), profile: createDefaultProfile('other') }]) {
    const { calls } = bridge(undefined, active);
    const { button, status } = mount('profile-json');
    button.click();
    expect(calls.length).toBe(0);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(status()).toBe('Could not save file.');
    document.body.replaceChildren();
  }
});

it('invalidates a rendered button before the first save on a new revision', () => {
  const { port, calls } = bridge();
  const { button } = mount('profile-json');
  port.scope = { ...scope(), revision: 'changed' };
  button.click();
  expect(calls.length).toBe(0);
});

it('ignores late success from a superseded profile revision', async () => {
  const { port } = bridge();
  const { button, status } = mount('profile-json');
  button.click();
  port.scope = { ...scope(), revision: 'changed' };
  await Promise.resolve();
  expect(status()).toBe('');
});

it('does not treat an unknown bridge reply as success', async () => {
  bridge(async () => JSON.parse('"unknown"'));
  const { button, status } = mount('profile-json');
  button.click();
  await Promise.resolve();
  expect(status()).toBe('Could not save file.');
});

it.each(['../file.json', 'file.kml', '.file.json', 'file.json\n', 'file/path.json'])('blocks an unsafe basename %j', name => {
  const { calls } = bridge();
  const button = document.createElement('button');
  document.body.append(button);
  bindFileExport(button, () => {}, () => ({ kind: 'profile-json', suggestedBasename: name, contents: '{}' }));
  button.click();
  expect(calls.length).toBe(0);
});

it('blocks undeclared kinds and malformed Unicode before invoking the native port', () => {
  for (const file of [
    { kind: JSON.parse('"other"'), suggestedBasename: 'file.json', contents: '{}' },
    { kind: 'profile-json', suggestedBasename: 'file.json', contents: '\ud800' },
  ]) {
    const { calls } = bridge();
    const button = document.createElement('button');
    document.body.append(button);
    bindFileExport(button, () => {}, () => file);
    button.click();
    expect(calls.length).toBe(0);
  }
});

it('measures the content limit in UTF-8 bytes', async () => {
  const { calls } = bridge(async () => 'cancelled');
  const button = document.createElement('button');
  document.body.append(button);
  let contents = 'é'.repeat(4 * 1024 * 1024);
  bindFileExport(button, () => {}, () => ({ kind: 'profile-json', suggestedBasename: 'file.json', contents }));
  button.click();
  await Promise.resolve();
  expect(calls.length).toBe(1);
  expect(button.disabled).toBe(false);
  contents += 'a';
  button.click();
  expect(calls.length).toBe(1);
});
