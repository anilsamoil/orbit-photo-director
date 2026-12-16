export function devSourcePath(url: string, base = import.meta.env.BASE_URL): boolean {
  try {
    const path = new URL(url, 'http://localhost').pathname;
    const prefix = base.endsWith('/') ? base : `${base}/`;
    return path.startsWith(`${prefix}src/`);
  } catch {
    return false;
  }
}

export function bundledMapRecovery(dev: boolean, script: string | null, base = import.meta.env.BASE_URL): boolean {
  if (!script || devSourcePath(script, base)) return false;
  return dev ? script.includes('/assets/') : true;
}
