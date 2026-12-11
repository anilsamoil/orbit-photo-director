export type TestTransport = (input: string, init?: RequestInit) => Promise<unknown>;

export const transportHarness: { current: TestTransport | null; native: typeof fetch | null } = {
  current: null,
  native: null,
};
