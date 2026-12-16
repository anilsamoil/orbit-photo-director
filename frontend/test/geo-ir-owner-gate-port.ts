export function viteBoundPort(text: string): number | null {
  const plain = text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
  const match = /Local:\s+http:\/\/(?:127\.0\.0\.1|localhost):(\d+)\//.exec(plain);
  return match?.[1] ? Number(match[1]) : null;
}
