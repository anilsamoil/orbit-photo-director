import { installedHost } from './facade';
import type { FileExport, FileExportPort } from './types';

const MAX_BYTES = 8 * 1024 * 1024;

function target(): FileExportPort | 'browser' | null {
  try {
    const host = installedHost();
    if (host.capabilities.has('file-export.v1')) {
      const port = host.fileExport;
      return port?.scope && typeof port.save === 'function' ? port : null;
    }
    return !host.fileExport && host.capabilities.has('browser-download.v1') ? 'browser' : null;
  } catch {
    return null;
  }
}

function validate({ kind, suggestedBasename, contents }: FileExport) {
  const extension = kind === 'profile-json' ? '.json' : kind === 'photo-lookup-kml' ? '.kml' : null;
  if (!extension || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}\.[a-z]+$/.test(suggestedBasename)
      || !suggestedBasename.endsWith(extension) || typeof contents !== 'string' || !contents
      || contents.length > MAX_BYTES || /[\uD800-\uDFFF]/u.test(contents)
      || new TextEncoder().encode(contents).byteLength > MAX_BYTES) throw new Error();
}

/** A stale button cannot start a new export or display a result for a previous scope. */
export function bindFileExport(
  button: HTMLButtonElement,
  download: () => void,
  serialize: (scope: FileExportPort['scope']) => FileExport,
): void {
  const port = target();
  if (port === 'browser') {
    button.addEventListener('click', () => { if (target() === 'browser') download(); });
    return;
  }
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  button.after(status);
  if (!port) {
    button.disabled = true;
    status.textContent = 'Export unavailable.';
    return;
  }
  const scope = port.scope;
  const current = () => button.isConnected && port === target() && scope === port.scope;
  button.addEventListener('click', async () => {
    if (button.disabled || !current()) return;
    button.disabled = true;
    status.textContent = '';
    let message = 'Could not save file.';
    try {
      const file = serialize(scope);
      validate(file);
      if (!current()) return;
      const result = await port.save(file);
      if (result === 'saved') message = 'File saved.';
      if (result === 'cancelled') message = 'Export cancelled.';
    } catch {
      // Bridge errors may contain destination paths or file data.
    }
    if (current()) {
      status.textContent = message;
      button.disabled = false;
    }
  });
}
