import { describe, expect, it } from 'vitest';
import { DEV_BRIDGE_URL, resolveBridgeUrlFor } from '../src/bridge/url.js';

describe('bridge URL resolution', () => {
  const prodHttps = { search: '', isDev: false, protocol: 'https:', host: 'pilot.example.com' };

  it('uses the same-origin websocket endpoint outside dev', () => {
    expect(resolveBridgeUrlFor(prodHttps)).toBe('wss://pilot.example.com/ws');
    expect(
      resolveBridgeUrlFor({ search: '', isDev: false, protocol: 'http:', host: '127.0.0.1:8080' }),
    ).toBe('ws://127.0.0.1:8080/ws');
  });

  it('keeps the local bridge port in dev', () => {
    expect(
      resolveBridgeUrlFor({
        search: '',
        isDev: true,
        protocol: 'http:',
        host: 'localhost:5173',
      }),
    ).toBe(DEV_BRIDGE_URL);
  });

  it('lets an explicit ?ws= override win in every mode', () => {
    expect(
      resolveBridgeUrlFor({
        ...prodHttps,
        search: '?token=t&ws=wss%3A%2F%2Fother.example%2Fcustom',
      }),
    ).toBe('wss://other.example/custom');
  });
});
