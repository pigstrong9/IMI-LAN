// Tooltip text for the card signal meter — kept pure so tests can assert it.

export function signalTip(level = 0, ip = '', rate = null) {
  const parts = [`链路质量 ${level}/5`];
  if (rate != null) parts.push(`${rate.toFixed(2)} Mbps`);
  if (ip) parts.push(`IP ${ip}`);
  return parts.join(' · ');
}
