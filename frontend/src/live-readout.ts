const NARROW = '(max-width: 700px)';

// The document has one live readout. Reuse its binding until a header element changes.
let binding: {
  button: HTMLButtonElement;
  panel: HTMLElement;
  tabs: HTMLElement | null;
  identity: HTMLElement | null;
  dispose: () => void;
} | undefined;

export function bindLiveReadout(): void {
  const button = document.getElementById('live-readout-toggle');
  const panel = document.getElementById('live-readout');
  const tabs = document.querySelector<HTMLElement>('.topbar .tabs');
  const identity = panel?.closest<HTMLElement>('.topbar-identity') ?? null;
  if (binding && binding.button === button && binding.panel === panel
    && binding.tabs === tabs && binding.identity === identity) return;
  binding?.dispose();
  binding = undefined;
  if (!(button instanceof HTMLButtonElement) || !(panel instanceof HTMLElement)) return;
  const narrow = window.matchMedia(NARROW);
  const apply = (): void => {
    const open = button.getAttribute('aria-expanded') === 'true';
    panel.hidden = narrow.matches && !open;
  };
  const toggle = (): void => {
    const open = button.getAttribute('aria-expanded') === 'true';
    button.setAttribute('aria-expanded', open ? 'false' : 'true');
    apply();
  };
  button.addEventListener('click', toggle);
  narrow.addEventListener('change', apply);
  apply();

  // On one-row layouts, late telemetry must not slide a tab out from under a press.
  let release: (() => void) | undefined;
  const press = (event: PointerEvent): void => {
    if (!identity || !event.isPrimary || event.button !== 0) return;
    release?.();
    if (narrow.matches || panel.hidden || getComputedStyle(panel).display === 'none') return;
    const width = identity.style.width;
    const overflow = identity.style.overflow;
    identity.style.width = `${identity.getBoundingClientRect().width}px`;
    identity.style.overflow = 'clip';
    const end = (): void => {
      window.removeEventListener('pointerup', finish, true);
      window.removeEventListener('pointercancel', finish, true);
      window.removeEventListener('blur', end);
      window.removeEventListener('pagehide', end);
      document.removeEventListener('visibilitychange', end);
      narrow.removeEventListener('change', end);
      identity.style.width = width;
      identity.style.overflow = overflow;
      release = undefined;
    };
    release = end;
    const finish = (next: PointerEvent): void => {
      if (next.pointerId === event.pointerId) end();
    };
    window.addEventListener('pointerup', finish, true);
    window.addEventListener('pointercancel', finish, true);
    window.addEventListener('blur', end);
    window.addEventListener('pagehide', end);
    document.addEventListener('visibilitychange', end);
    narrow.addEventListener('change', end);
  };
  tabs?.addEventListener('pointerdown', press);
  binding = {
    button, panel, tabs, identity,
    dispose() {
      release?.();
      tabs?.removeEventListener('pointerdown', press);
      button.removeEventListener('click', toggle);
      narrow.removeEventListener('change', apply);
    },
  };
}
