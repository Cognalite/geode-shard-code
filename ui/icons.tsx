// Small line icons in the native style (16px box, 1.5px stroke, currentColor).
const base = { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };

export function BranchIcon() {
  return <svg {...base}><circle cx="4.5" cy="3.5" r="1.5" /><circle cx="4.5" cy="12.5" r="1.5" /><circle cx="11.5" cy="5.5" r="1.5" /><path d="M4.5 5v6M11.5 7c0 2.5-2 3.5-7 4" /></svg>;
}
export function DiffIcon() {
  return <svg {...base}><path d="M5 2.5v5M2.5 5h5M2.5 12.5h5" /><path d="M10.5 2.5h3v11h-3" /></svg>;
}
export function HarnessIcon() {
  return <svg {...base}><rect x="2" y="3" width="12" height="10" rx="2" /><path d="M5 7l2 1.5L5 10M8.5 10.5h2.5" /></svg>;
}
export function GaugeIcon() {
  return <svg {...base}><path d="M2.5 11.5a5.5 5.5 0 1 1 11 0" /><path d="M8 11.5l2.5-4" /></svg>;
}
export function CodeIcon() {
  return <svg {...base}><path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5" /></svg>;
}
export function ChatIcon() {
  return <svg {...base}><path d="M2.5 4.5a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H7l-3 2.5v-2.5h0a2 2 0 0 1-1.5-2z" /></svg>;
}
