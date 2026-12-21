// Tooltip text for the card signal meter — kept pure so tests can assert it.
// The meter is fed by camera→NAS media bitrate, not radio/link quality: a static
// night scene on H.265 easily sits at 0.1–0.2 Mbps on a perfectly healthy link,
// so the tooltip must not call it「链路质量」(issue #16).
export function signalTip(level = 0, ip = '', rate = null) {
  void level; // kept for call-site compatibility; the wording is rate-based
  const parts = [rate != null ? `实时码率 ${rate.toFixed(2)} Mbps` : '实时码率 —'];
  if (ip) parts.push(`IP ${ip}`);
  return parts.join(' · ');
}
