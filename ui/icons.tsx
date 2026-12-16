import type { ReactNode } from 'react';

const base = { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };
const ico = (children: ReactNode, extra?: Record<string, unknown>) => <svg {...base} {...extra}>{children}</svg>;

export const BranchIcon = () => ico(<><circle cx="4.5" cy="3.5" r="1.5" /><circle cx="4.5" cy="12.5" r="1.5" /><circle cx="11.5" cy="5.5" r="1.5" /><path d="M4.5 5v6M11.5 7c0 2.5-2 3.5-7 4" /></>);
export const DiffIcon = () => ico(<><path d="M5 2.5v5M2.5 5h5M2.5 12.5h5" /><path d="M10.5 2.5h3v11h-3" /></>);
export const CodeIcon = () => ico(<path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5" />);
export const MoreIcon = () => ico(<><circle cx="3.5" cy="8" r=".6" /><circle cx="8" cy="8" r=".6" /><circle cx="12.5" cy="8" r=".6" /></>);
export const ChevronIcon = ({ open }: { open: boolean }) => ico(<path d="M6 4l4 4-4 4" />, { width: 12, height: 12, style: { transform: open ? 'rotate(90deg)' : undefined, transition: 'transform .2s cubic-bezier(.16, 1, .3, 1)' } });
export const PaperclipIcon = () => ico(<path d="M13 7.5l-5 5a3 3 0 0 1-4.2-4.2l5.3-5.3a2 2 0 0 1 2.8 2.8L6.6 11a1 1 0 0 1-1.4-1.4L10 4.8" />);
export const UpIcon = () => ico(<path d="M4 10l4-4 4 4" />);
export const DownIcon = () => ico(<path d="M4 6l4 4 4-4" />);
export const UndoIcon = () => ico(<><path d="M5.5 3.5L2.5 6.5l3 3" /><path d="M2.5 6.5h7a3.5 3.5 0 0 1 0 7H7" /></>);
export const WorktreeIcon = () => ico(<><path d="M8 14V8M8 8L4 4.5M8 8l4-3.5" /><circle cx="4" cy="3.5" r="1.3" /><circle cx="12" cy="3.5" r="1.3" /></>);
export const PullRequestIcon = () => ico(<><circle cx="4.5" cy="3.5" r="1.5" /><circle cx="4.5" cy="12.5" r="1.5" /><circle cx="11.5" cy="12.5" r="1.5" /><path d="M4.5 5v6M11.5 11V6.5a2 2 0 0 0-2-2H8M9.5 3 8 4.5 9.5 6" /></>);
export const ExternalLinkIcon = () => ico(<path d="M9.5 2.5h4v4M13.5 2.5L7 9M6.5 4H4a1.5 1.5 0 0 0-1.5 1.5v6.5A1.5 1.5 0 0 0 4 13.5h6.5A1.5 1.5 0 0 0 12 12V9.5" />);
export const GitCommitIcon = () => ico(<><circle cx="8" cy="8" r="2.2" /><path d="M2 8h3.8M10.2 8H14" /></>);
export const GaugeIcon = () => ico(<><path d="M2.5 11.5a5.5 5.5 0 1 1 11 0" /><path d="M8 10.5 11 6.5" /><circle cx="8" cy="10.5" r=".9" /></>);

const HARNESS_PATHS: Record<string, string> = {
  claude: 'M8 2v12M2 8h12M3.8 3.8l8.4 8.4M12.2 3.8l-8.4 8.4',
  codex: 'M6 3.5H5a1.5 1.5 0 0 0-1.5 1.5v1.5L2.5 8l1 1.5V11A1.5 1.5 0 0 0 5 12.5h1M10 3.5h1A1.5 1.5 0 0 1 12.5 5v1.5l1 1.5-1 1.5V11a1.5 1.5 0 0 1-1.5 1.5h-1',
  agy: 'M8 10.5V2.5M5 5.5l3-3 3 3M2.5 13.5c1.5-1.7 3.4-2.5 5.5-2.5s4 .8 5.5 2.5',
};
/** Plain geometric glyph per CLI (original shapes, not vendor logos). */
export const HarnessGlyph = ({ id }: { id: string }) => ico(<path d={HARNESS_PATHS[id] ?? HARNESS_PATHS.claude} />);
