/** Register only desktops actually owned by this Host, never every possible seat. */
export function browserBoxServers(box) {
  const windows = new Set([0]);
  const seen = new Set();
  for (let current = box; current && !seen.has(current); current = current.inner) {
    seen.add(current);
    for (const entry of current.windowConnections?.values?.() ?? []) {
      const index = entry?.window?.windowIndex;
      if (Number.isInteger(index) && index >= 0 && index <= 100) windows.add(index);
    }
  }
  return Object.fromEntries([...windows].map(index => [`playwright-proxy-w${index}`, {
    command: '/usr/local/bin/playwright-mcp',
    args: ['--cdp-endpoint', `http://127.0.0.1:${9222 + index}`, '--timeout-action', '10000', '--timeout-navigation', '60000'],
  }]));
}
