/** 950, 12.4k, 128k, 1M */
export function tokens(n: number): string {
  if (n < 1000) return String(n);
  const [v, unit] = n < 999_500 ? [n / 1000, 'k'] : [n / 1_000_000, 'M'];
  return `${v < 99.95 ? Number(v.toFixed(1)) : Math.round(v)}${unit}`;
}
export const usd = (n: number) => (n < 0.01 ? '< $0.01' : `$${n.toFixed(2)}`);

export function ago(iso: string, now = Date.now()): string {
  const min = Math.floor((now - Date.parse(iso)) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  if (min < 24 * 60) return `${Math.floor(min / 60)} h ago`;
  const days = Math.floor(min / (24 * 60));
  return days === 1 ? 'yesterday' : days < 30 ? `${days} days ago` : new Date(iso).toLocaleDateString();
}
