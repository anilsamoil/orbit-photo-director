import { describe, expect, it, vi } from 'vitest';
import { bindLiveReadout } from '../src/live-readout';
import { bindTopbarPan } from '../src/topbar-pan';

function pointer(type: string, x: number): PointerEvent {
  return new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, pointerId: 1, button: 0, buttons: 1 });
}

describe('top bar pan', () => {
  it('scrolls when a drag starts on the Kp chip and leaves a tap as a click', () => {
    document.body.innerHTML = `
      <header class="topbar">
        <button id="kp-widget" type="button">Kp 3.0</button>
        <button id="tab-queue" type="button">Queue</button>
      </header>
    `;
    const bar = document.querySelector<HTMLElement>('.topbar')!;
    const kp = document.getElementById('kp-widget')!;
    bindTopbarPan(bar);
    let clicks = 0;
    kp.addEventListener('click', () => {
      clicks += 1;
    });

    kp.dispatchEvent(pointer('pointerdown', 180));
    bar.dispatchEvent(pointer('pointermove', 40));
    bar.dispatchEvent(pointer('pointerup', 40));
    expect(bar.scrollLeft).toBe(140);

    kp.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(clicks).toBe(0);

    kp.dispatchEvent(pointer('pointerdown', 180));
    kp.dispatchEvent(pointer('pointerup', 180));
    kp.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(clicks).toBe(1);
    expect(bar.scrollLeft).toBe(140);
  });
});

function readoutFixture() {
  document.body.innerHTML = `
    <header class="topbar">
      <div class="topbar-identity" style="width:auto;overflow:visible">
        <div id="live-readout"><span id="iss-now"></span></div>
        <button id="live-readout-toggle" aria-expanded="false">Status</button>
      </div>
      <nav class="tabs"><button id="tab-queue">Queue</button></nav>
    </header>
  `;
  const tabs = document.querySelector<HTMLElement>('.tabs')!;
  const identity = document.querySelector<HTMLElement>('.topbar-identity')!;
  const panel = document.getElementById('live-readout')!;
  const queue = document.getElementById('tab-queue')!;
  const media = window.matchMedia('(max-width: 700px)');
  const match = vi.spyOn(window, 'matchMedia').mockReturnValue(media);
  identity.getBoundingClientRect = () => new DOMRect(0, 0, 254.5, 44);
  try { bindLiveReadout(); } finally { match.mockRestore(); }
  bindTopbarPan(tabs);
  const down = (options: PointerEventInit = {}) => queue.dispatchEvent(new PointerEvent('pointerdown', {
    bubbles: true, cancelable: true, pointerId: 7, isPrimary: true, button: 0, clientX: 180, ...options,
  }));
  return { identity, panel, queue, tabs, media, down };
}

describe('tab presses during live updates', () => {
  it('keeps the tab in place until its own pointer releases without taking over the click', () => {
    const { identity, queue, down } = readoutFixture();
    const clicked = vi.fn();
    queue.addEventListener('click', clicked);
    queue.focus();
    expect(down()).toBe(true);
    document.getElementById('iss-now')!.textContent = 'ISS over the Pacific';
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 8 }));
    expect(identity.style.width).toBe('254.5px');
    expect(identity.style.overflow).toBe('clip');
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 7 }));
    expect(identity.style.width).toBe('auto');
    expect(identity.style.overflow).toBe('visible');
    expect(document.activeElement).toBe(queue);
    expect(clicked).not.toHaveBeenCalled();
    queue.click();
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(document.getElementById('iss-now')!.textContent).toBe('ISS over the Pacific');
  });

  it.each(['pointercancel', 'blur', 'pagehide', 'visibilitychange', 'change'])('cleans up a press on %s', (event) => {
    const { identity, media, down } = readoutFixture();
    down();
    expect(identity.style.width).toBe('254.5px');
    if (event === 'pointercancel') window.dispatchEvent(new PointerEvent(event, { pointerId: 7 }));
    else if (event === 'visibilitychange') document.dispatchEvent(new Event(event));
    else if (event === 'change') media.dispatchEvent(new Event(event));
    else window.dispatchEvent(new Event(event));
    expect(identity.style.width).toBe('auto');
    expect(identity.style.overflow).toBe('visible');
  });

  it('ignores secondary presses and hidden telemetry', () => {
    const { identity, panel, down } = readoutFixture();
    down({ button: 2 });
    expect(identity.style.width).toBe('auto');
    down({ isPrimary: false });
    expect(identity.style.width).toBe('auto');
    panel.hidden = true;
    down();
    expect(identity.style.width).toBe('auto');
    panel.hidden = false;
    panel.style.display = 'none';
    down();
    expect(identity.style.width).toBe('auto');
  });

  it('preserves drag suppression across a new press after a missing release', () => {
    const { identity, queue, tabs, down } = readoutFixture();
    const clicked = vi.fn();
    queue.addEventListener('click', clicked);
    down();
    down({ pointerId: 9 });
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 7 }));
    expect(identity.style.width).toBe('254.5px');
    tabs.dispatchEvent(new PointerEvent('pointermove', { pointerId: 9, clientX: 40 }));
    tabs.dispatchEvent(new PointerEvent('pointerup', { pointerId: 9, clientX: 40 }));
    expect(identity.style.width).toBe('auto');
    expect(tabs.scrollLeft).toBe(140);
    queue.click();
    expect(clicked).not.toHaveBeenCalled();
  });
});

describe('live readout initialization', () => {
  it('restores the original styles after repeated binding, including a bind mid-press', () => {
    const { identity, down } = readoutFixture();
    bindLiveReadout();
    down();
    expect(identity.style.width).toBe('254.5px');
    expect(identity.style.overflow).toBe('clip');
    bindLiveReadout();
    expect(identity.style.width).toBe('254.5px');
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 7 }));
    expect(identity.style.width).toBe('auto');
    expect(identity.style.overflow).toBe('visible');
  });

  it('toggles once after repeated binding and binds a replacement header independently', () => {
    readoutFixture();
    bindLiveReadout();
    const toggle = document.getElementById('live-readout-toggle')!;
    toggle.click();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const { identity, down } = readoutFixture();
    const replacement = document.getElementById('live-readout-toggle')!;
    replacement.click();
    expect(replacement.getAttribute('aria-expanded')).toBe('true');
    down();
    expect(identity.style.width).toBe('254.5px');
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 7 }));
    expect(identity.style.width).toBe('auto');
    expect(identity.style.overflow).toBe('visible');
  });
});

it('releases a held press and removes stale listeners when header elements change', () => {
  const { identity, down, tabs, queue } = readoutFixture();
  const previous = document.getElementById('live-readout-toggle')!;
  const replacement = previous.cloneNode(true) as HTMLButtonElement;
  down();
  expect(identity.style.width).toBe('254.5px');
  previous.replaceWith(replacement);
  bindLiveReadout();
  expect(identity.style.width).toBe('auto');
  expect(identity.style.overflow).toBe('visible');
  previous.click();
  expect(previous.getAttribute('aria-expanded')).toBe('false');
  replacement.click();
  expect(replacement.getAttribute('aria-expanded')).toBe('true');

  const newTabs = tabs.cloneNode(true) as HTMLElement;
  tabs.replaceWith(newTabs);
  bindLiveReadout();
  down();
  expect(identity.style.width).toBe('auto');
  const next = newTabs.querySelector('button')!;
  expect(next).not.toBe(queue);
  next.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 9, isPrimary: true, button: 0 }));
  expect(identity.style.width).toBe('254.5px');
  window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 7 }));
  expect(identity.style.width).toBe('254.5px');
  window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 9 }));
  expect(identity.style.width).toBe('auto');
});
