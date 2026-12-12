import { describe, expect, it } from 'vitest';

import { viteBoundPort } from './geo-ir-owner-gate-port';

function paint(text: string, open: string, close: string): string {
  return `${open}${text}${close}`;
}

describe('vite bound port', () => {
  it('reads the port from colored vite Local output', () => {
    const bold = (value: string) => paint(value, '\u001b[1m', '\u001b[22m');
    const cyan = (value: string) => paint(value, '\u001b[36m', '\u001b[39m');
    const green = (value: string) => paint(value, '\u001b[32m', '\u001b[39m');
    const url = cyan(`http://127.0.0.1:${bold('41731')}/`);
    const line = `  ${green('➜')}  ${bold('Local')}:   ${url}\n`;
    expect(viteBoundPort(line)).toBe(41731);
  });

  it('reads a plain Local url', () => {
    expect(viteBoundPort('  Local:   http://localhost:5173/\n')).toBe(5173);
  });
});
