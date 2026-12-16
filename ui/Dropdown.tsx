import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { Icon, TextField, useField, type BadgeTone } from '@geode/ui';
import { HARNESS_IDS, HARNESS_NAMES, type CodeSettings, type HarnessDetection, type HarnessId, type HarnessSettings } from '../shared/types';
import { effortLabel, rovingListKeyDown } from './format';
import { HarnessGlyph } from './icons';
import { effortsFor, modelFor, reconcileEffort, type PickerModel } from './state';

export interface DropdownOption<T extends string = string> {
  value: T;
  label: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  dot?: BadgeTone;
  badge?: ReactNode;
  disabled?: boolean;
  text?: string;
}

export interface DropdownProps<T extends string = string> {
  options: readonly DropdownOption<NoInfer<T>>[];
  value: T;
  onChange(value: NoInfer<T>): void;
  label: string;
  id?: string;
  disabled?: boolean;
  placeholder?: string;
  searchable?: boolean;
  searchPlaceholder?: string;
  align?: 'start' | 'end';
  compact?: boolean;
  className?: string;
  menuClassName?: string;
  onOpenChange?(open: boolean): void;
  'aria-invalid'?: boolean | 'true' | 'false';
  'data-testid'?: string;
}

const SUPPORTS_POPOVER = typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover === 'function';

type FloatingStyle = CSSProperties & { '--cm-float-max-h'?: string; '--cm-float-max-w'?: string };

const sameFloatStyle = (a: FloatingStyle | undefined, b: FloatingStyle) =>
  !!a && a.left === b.left && a.right === b.right && a.top === b.top && a.bottom === b.bottom
  && a['--cm-float-max-h'] === b['--cm-float-max-h'] && a['--cm-float-max-w'] === b['--cm-float-max-w'];

/** Shared viewport-clamped floating panel placement hook used by ModelPicker, Dropdown and BranchPopover. */
export function useFloatingPlacement(
  open: boolean,
  triggerRef: RefObject<HTMLElement | null>,
  panelRef: RefObject<HTMLElement | null>,
  opts: {
    align?: 'start' | 'end';
    prefer?: 'below' | 'above';
    margin?: number;
    gap?: number;
    preferredHeight?: number;
    minHeight?: number;
    fallbackSide?: boolean;
    useTopLayer?: boolean;
    flipAbove?: boolean;
    deps?: unknown;
  } = {},
): CSSProperties | undefined {
  const {
    align = 'end', prefer = 'below', margin = 8, gap = 4,
    preferredHeight, minHeight = 180, fallbackSide = false,
    useTopLayer = false, flipAbove = true, deps,
  } = opts;
  const [pos, setPos] = useState<FloatingStyle>();
  useLayoutEffect(() => {
    const box = panelRef.current;
    if (!open || !box) { setPos(undefined); return; }
    if (useTopLayer && SUPPORTS_POPOVER) try { if (!box.matches(':popover-open')) box.showPopover(); } catch {}
    const place = () => {
      const anchor = triggerRef.current?.getBoundingClientRect(), el = panelRef.current;
      if (!anchor || !el) return;
      const vw = window.innerWidth, vh = window.innerHeight;
      const w = el.offsetWidth || 300;
      const desiredH = preferredHeight ?? (el.offsetHeight || 200);
      const spaceBelow = Math.max(0, Math.floor(vh - anchor.bottom - gap - margin));
      const spaceAbove = Math.max(0, Math.floor(anchor.top - gap - margin));
      const spaceLeft = Math.max(0, Math.floor(anchor.left - gap - margin));
      const next: FloatingStyle = { left: 'auto', right: 'auto', top: 'auto', bottom: 'auto' };

      if (fallbackSide && Math.max(spaceAbove, spaceBelow) < minHeight && spaceLeft >= 320) {
        const maxH = Math.max(120, Math.floor(vh - margin * 2));
        const h = Math.min(desiredH, maxH);
        next.right = Math.round(vw - (anchor.left - gap));
        next.top = Math.round(Math.max(margin, Math.min(anchor.top + anchor.height / 2 - h / 2, vh - margin - h)));
        next['--cm-float-max-h'] = `${maxH}px`;
        next['--cm-float-max-w'] = `${spaceLeft}px`;
      } else {
        next.left = Math.round(Math.max(margin, Math.min(align === 'end' ? anchor.right - w : anchor.left, vw - w - margin)));
        const placeAbove = !flipAbove ? false : prefer === 'above'
          ? (spaceAbove >= desiredH || spaceAbove >= spaceBelow)
          : (spaceBelow < desiredH && spaceAbove > spaceBelow);
        if (placeAbove) {
          next.bottom = Math.round(vh - (anchor.top - gap));
          next['--cm-float-max-h'] = `${Math.max(0, spaceAbove)}px`;
        } else {
          next.top = Math.round(anchor.bottom + gap);
          next['--cm-float-max-h'] = `${Math.max(0, spaceBelow)}px`;
        }
      }
      setPos(c => (sameFloatStyle(c, next) ? c : next));
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(box);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      if (useTopLayer && SUPPORTS_POPOVER) try { if (box.matches(':popover-open')) box.hidePopover(); } catch {}
    };
  }, [open, align, prefer, margin, gap, preferredHeight, minHeight, fallbackSide, useTopLayer, flipAbove, deps]);
  return pos;
}

const optionSearchText = (o: DropdownOption<string>) =>
  o.text ?? `${o.value} ${typeof o.label === 'string' ? o.label : ''} ${typeof o.description === 'string' ? o.description : ''}`;

/** Shared status descriptor for a CLI harness across settings, pickers and dialogs. */
export function harnessBadgeState(detection: HarnessDetection | undefined, enabled: boolean): { tone: BadgeTone; label: string; short: string } {
  if (!enabled) return { tone: 'neutral', label: 'Off', short: 'Off' };
  if (!detection) return { tone: 'neutral', label: 'Checking…', short: 'Checking…' };
  if (detection.usable) {
    const label = `Ready${detection.version ? ` · ${detection.version}` : ''}`;
    return { tone: 'success', label, short: label };
  }
  const label = !detection.installed ? 'Not installed' : !detection.authenticated ? 'Not signed in' : 'Not ready';
  return { tone: detection.installed ? 'warning' : 'neutral', label, short: label };
}

/** Shared CLI dropdown options builder (General settings, CLIs mobile picker, Project settings, Automations). */
export function cliDropdownOptions<T extends string = HarnessId>(
  harnesses: readonly HarnessDetection[],
  settings: CodeSettings | null | undefined,
  opts: { leading?: DropdownOption<T>[]; disableOff?: boolean; offDescription?: string } = {},
): DropdownOption<T>[] {
  return [
    ...(opts.leading ?? []),
    ...HARNESS_IDS.map(id => {
      const enabled = settings?.harnesses[id].enabled ?? true;
      const st = harnessBadgeState(harnesses.find(h => h.id === id), enabled);
      return {
        value: id as T,
        label: HARNESS_NAMES[id],
        icon: <HarnessGlyph id={id} />,
        dot: st.tone,
        description: !enabled && opts.offDescription ? opts.offDescription : st.label,
        disabled: opts.disableOff ? !enabled : undefined,
      };
    }),
  ];
}

/** Shared model dropdown options builder (CodeSettings, ProjectDialogs, AutomationSettings). */
export function modelDropdownOptions(
  models: readonly PickerModel[],
  emptyOption: DropdownOption<string> = { value: '', label: 'CLI default' },
): DropdownOption<string>[] {
  return [
    emptyOption,
    ...models.map(m => ({
      value: m.id,
      label: m.hidden ? `${m.name} (hidden)` : m.unlisted ? `${m.id} (not listed)` : m.name,
      badge: m.isDefault ? 'Default' : m.custom ? 'Custom' : undefined,
      description: m.description ?? (m.name !== m.id ? m.id : undefined),
      text: `${m.name} ${m.id} ${m.description ?? ''}`,
    })),
  ];
}

/** Shared reasoning effort dropdown options builder. */
export function effortDropdownOptions(
  efforts: readonly string[],
  opts: { staleValue?: string; defaultEffort?: string; emptyLabel?: string; emptyDescription?: string } = {},
): DropdownOption<string>[] {
  return [
    ...(opts.staleValue ? [{ value: opts.staleValue, label: `${effortLabel(opts.staleValue)} (unavailable)`, description: 'Not supported by the selected model — choose another level.', disabled: true }] : []),
    { value: '', label: opts.emptyLabel ?? (opts.defaultEffort ? `Default (${effortLabel(opts.defaultEffort)})` : 'Default'), description: opts.emptyDescription },
    ...efforts.map(e => ({ value: e, label: effortLabel(e) })),
  ];
}

export function reconcileModelEffort(
  id: HarnessId, detection: HarnessDetection | undefined, harnessSettings: HarnessSettings | undefined, modelId: string, currentEffort: string,
): string {
  const { efforts, unknown } = effortsFor(id, detection, modelFor(detection, harnessSettings, modelId));
  return reconcileEffort(currentEffort, efforts, unknown);
}

/**
 * Theme-native custom dropdown using an in-tree top-layer `popover="manual"` panel so nested
 * dropdowns inside `@geode/ui` `Popover`s never trigger parent outside-click dismissal.
 */
export default function Dropdown<T extends string = string>({
  options, value, onChange, label, id, disabled = false, placeholder = 'Choose…',
  searchable, searchPlaceholder = 'Filter…', align = 'end', compact = false,
  className, menuClassName, onOpenChange, 'aria-invalid': ariaInvalid, 'data-testid': testId,
}: DropdownProps<T>) {
  const field = useField();
  const generatedId = useId();
  const triggerId = id ?? field?.id ?? `cm-dd-${generatedId}`;
  const menuId = `cm-dd-menu-${generatedId}`;
  const [open, setOpenState] = useState(false);
  const [query, setQuery] = useState('');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const isOpen = open && !disabled;

  const setOpen = useCallback((next: boolean) => { setOpenState(next); onOpenChange?.(next); }, [onOpenChange]);
  const close = useCallback((refocus = true) => { setOpen(false); if (refocus) triggerRef.current?.focus({ preventScroll: true }); }, [setOpen]);
  useEffect(() => { if (disabled && open) setOpen(false); }, [disabled, open, setOpen]);

  const position = useFloatingPlacement(isOpen, triggerRef, menuRef, { align, useTopLayer: true });
  const selected = options.find(o => o.value === value);
  const showSearch = searchable ?? options.length > 8;
  const trimmed = query.trim().toLowerCase();
  const filtered = isOpen && trimmed ? options.filter(o => optionSearchText(o).toLowerCase().includes(trimmed)) : options;

  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const path = event.composedPath();
      if ((menuRef.current && path.includes(menuRef.current)) || (triggerRef.current && path.includes(triggerRef.current))) return;
      setOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault(); event.stopPropagation(); close(true);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => { document.removeEventListener('pointerdown', onPointerDown); document.removeEventListener('keydown', onKeyDown, true); };
  }, [isOpen, setOpen, close]);

  useEffect(() => {
    if (!isOpen) { setQuery(''); return; }
    const frame = requestAnimationFrame(() => {
      if (showSearch && searchRef.current) searchRef.current.focus({ preventScroll: true });
      else (listRef.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]:not(:disabled)') ?? listRef.current?.querySelector<HTMLButtonElement>('[role="option"]:not(:disabled)'))?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [isOpen, showSearch]);

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); }
  };

  return <>
    <button
      ref={triggerRef} id={triggerId} type="button"
      className={['ui-input', 'cm-dropdown-trigger', compact ? 'cm-dropdown-compact' : '', className ?? ''].filter(Boolean).join(' ')}
      disabled={disabled} aria-haspopup="listbox" aria-expanded={isOpen} aria-controls={isOpen ? menuId : undefined}
      aria-label={label} aria-describedby={field?.describedBy} aria-invalid={ariaInvalid ?? (field?.invalid || undefined)}
      data-testid={testId} onClick={() => { if (!disabled) setOpen(!isOpen); }}
    >
      <span className="cm-dropdown-value">
        {selected?.icon && <span className="cm-dropdown-icon" aria-hidden="true">{selected.icon}</span>}
        {selected?.dot && <span className="cm-dropdown-dot" data-tone={selected.dot} aria-hidden="true" />}
        <span className="cm-dropdown-text">{selected ? selected.label : placeholder}</span>
      </span>
      <span className="cm-dropdown-chevron" aria-hidden="true"><Icon name="chevron" /></span>
    </button>
    {isOpen && (
      <div
        ref={menuRef} id={menuId} role="dialog" aria-label={label} popover={SUPPORTS_POPOVER ? 'manual' : undefined}
        className={['ui-popover', 'cm-dropdown-menu', menuClassName ?? ''].filter(Boolean).join(' ')}
        data-placed={position ? 'true' : undefined} style={position ?? { left: 0, top: 0 }} onKeyDown={handleMenuKeyDown}
      >
        {showSearch && (
          <div className="cm-dropdown-search">
            <TextField
              ref={searchRef} type="search" value={query} placeholder={searchPlaceholder} aria-label={`Filter ${label}`}
              onChange={event => setQuery(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'ArrowDown') {
                  const first = listRef.current?.querySelector<HTMLButtonElement>('[role="option"]:not(:disabled)');
                  if (first) { event.preventDefault(); first.focus(); }
                } else if (event.key === 'Enter' && filtered.length === 1 && !filtered[0]!.disabled) {
                  event.preventDefault(); onChange(filtered[0]!.value); close(true);
                }
              }}
            />
          </div>
        )}
        <div ref={listRef} className="cm-dropdown-list" role="listbox" aria-label={label} onKeyDown={e => rovingListKeyDown(e, listRef.current, '[role="option"]:not(:disabled)', true)}>
          {filtered.map(option => {
            const isSelected = option.value === value;
            return <button
              key={option.value || '__empty__'} type="button" role="option" aria-selected={isSelected} disabled={option.disabled}
              className={`cm-dropdown-item${isSelected ? ' selected' : ''}`}
              onClick={() => { if (!option.disabled) { onChange(option.value); close(true); } }}
            >
              <span className="cm-dropdown-item-row">
                {option.icon && <span className="cm-dropdown-icon" aria-hidden="true">{option.icon}</span>}
                {option.dot && <span className="cm-dropdown-dot" data-tone={option.dot} aria-hidden="true" />}
                <span className="cm-dropdown-item-label">{option.label}</span>
                {option.badge && <span className="cm-tag">{option.badge}</span>}
                {isSelected && <span className="cm-dropdown-check" aria-hidden="true"><Icon name="check" /></span>}
              </span>
              {option.description && <small className="cm-dropdown-item-desc">{option.description}</small>}
            </button>;
          })}
          {filtered.length === 0 && <p className="cm-dropdown-empty">No options match “{query.trim()}”.</p>}
        </div>
      </div>
    )}
  </>;
}
