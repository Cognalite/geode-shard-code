import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type RefObject } from 'react';
import { barLengths, type RailPrompt } from './prompt-rail';

export { barLengths, promptPreview, railPrompts, turnExchangeSize, type RailPrompt } from './prompt-rail';

const READING_LINE = 0.35;
const REACH = 2.2;

/** Soundwave navigation rail along the timeline's left edge, matching Chat Mode's PromptRail. */
export default function PromptRail({ prompts, scrollerRef, onNavigate, streaming = false }: {
  prompts: readonly RailPrompt[];
  scrollerRef: RefObject<HTMLDivElement | null>;
  onNavigate: (prompt: RailPrompt) => Promise<void>;
  streaming?: boolean;
}) {
  const [overflowing, setOverflowing] = useState(false);
  const [active, setActive] = useState(-1);
  const [label, setLabel] = useState<{ index: number; top: number }>();
  const listRef = useRef<HTMLOListElement>(null);
  const tickRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const navigating = useRef(0);
  const measureFrame = useRef(0);
  const swellFrame = useRef(0);
  const pointer = useRef<number | undefined>(undefined);
  const promptsRef = useRef(prompts);
  promptsRef.current = prompts;
  tickRefs.current.length = prompts.length;
  const ids = prompts.map(prompt => prompt.id).join('|');
  const lengths = useMemo(() => barLengths(prompts.map(prompt => prompt.size)), [prompts]);

  const swell = useCallback(() => {
    swellFrame.current = 0;
    const y = pointer.current;
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const reach = reduced ? 0.35 : REACH;
    for (const tick of tickRefs.current) {
      if (!tick) continue;
      let amount = 0;
      if (y !== undefined) {
        const bounds = tick.getBoundingClientRect();
        const distance = (y - (bounds.top + bounds.height / 2)) / bounds.height;
        amount = Math.exp(-(distance * distance) / (2 * reach * reach));
      }
      tick.style.setProperty('--swell', amount < 0.02 ? '0' : amount.toFixed(3));
    }
  }, []);

  const track = (y: number | undefined) => {
    pointer.current = y;
    if (!swellFrame.current) swellFrame.current = requestAnimationFrame(swell);
  };

  useEffect(() => () => {
    cancelAnimationFrame(swellFrame.current);
    cancelAnimationFrame(measureFrame.current);
  }, []);

  const measure = useCallback(() => {
    const list = promptsRef.current;
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const remaining = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    setOverflowing(scroller.scrollHeight - scroller.clientHeight > 4);
    if (navigating.current) return;
    if (list.length && remaining <= 2) {
      setActive(list.length - 1);
      return;
    }
    const line = scroller.getBoundingClientRect().top + scroller.clientHeight * READING_LINE;
    const elements = new Map([...scroller.querySelectorAll<HTMLElement>('.cm-turn[data-turn-id]')].map(el => [el.dataset.turnId!, el]));
    let current = -1;
    list.forEach((prompt, index) => {
      const el = elements.get(prompt.id);
      if (el && el.getBoundingClientRect().top <= line) current = index;
    });
    setActive(list.length ? Math.max(current, 0) : -1);
  }, [scrollerRef]);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    navigating.current = 0;
    if (!scroller) return;
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    measure();
    scroller.addEventListener('scroll', schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(scroller);
    if (scroller.firstElementChild) observer.observe(scroller.firstElementChild);
    return () => {
      cancelAnimationFrame(frame);
      scroller.removeEventListener('scroll', schedule);
      observer.disconnect();
    };
  }, [measure, scrollerRef, ids]);

  useEffect(() => {
    const list = listRef.current;
    const tick = tickRefs.current[active];
    if (!list || !tick || list.scrollHeight <= list.clientHeight) return;
    const top = tick.offsetTop - list.offsetTop;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (top + tick.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = top + tick.offsetHeight - list.clientHeight;
  }, [active]);

  if (prompts.length < 2 || !overflowing) return null;

  const go = (index: number) => {
    const target = prompts[index];
    if (!target) return;
    const navigation = ++navigating.current;
    setActive(index);
    void onNavigate(target).finally(() => {
      if (navigating.current !== navigation) return;
      navigating.current = 0;
      cancelAnimationFrame(measureFrame.current);
      measureFrame.current = requestAnimationFrame(measure);
    });
  };

  const showLabel = (index: number) => {
    const tick = tickRefs.current[index];
    const rail = tick?.closest<HTMLElement>('.cm-prompt-rail');
    if (!tick || !rail) return;
    const bounds = tick.getBoundingClientRect();
    setLabel({ index, top: bounds.top + bounds.height / 2 - rail.getBoundingClientRect().top });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLOListElement>) => {
    const current = tickRefs.current.findIndex(tick => tick === document.activeElement);
    if (current < 0) return;
    const next = event.key === 'ArrowDown' ? current + 1 : event.key === 'ArrowUp' ? current - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? prompts.length - 1 : undefined;
    if (next === undefined) return;
    event.preventDefault();
    tickRefs.current[Math.min(Math.max(next, 0), prompts.length - 1)]?.focus();
  };

  const clearHover = () => {
    setLabel(undefined);
    track(undefined);
  };

  const focusable = active >= 0 ? active : 0;

  return <nav data-part="code.prompt-navigation" className="cm-prompt-rail" aria-label="Prompts in this thread" onMouseLeave={clearHover}>
    <ol ref={listRef} className="cm-prompt-rail-list" onKeyDown={onKeyDown} onScroll={clearHover} onMouseMove={event => track(event.clientY)}>
      {prompts.map((prompt, index) => <li key={prompt.id}>
        <button
          ref={element => { tickRefs.current[index] = element; }}
          type="button"
          data-part="code.prompt"
          data-state={index === active ? 'selected' : undefined}
          className="cm-prompt-rail-tick"
          data-testid="cm-prompt-rail-tick"
          data-streaming={streaming && index === prompts.length - 1 ? '' : undefined}
          style={{ '--bar': `${lengths[index]!.toFixed(1)}px` } as CSSProperties}
          aria-label={`Prompt ${index + 1}: ${prompt.label}`}
          aria-current={index === active ? 'location' : undefined}
          tabIndex={index === focusable ? 0 : -1}
          onClick={() => go(index)}
          onMouseEnter={() => showLabel(index)}
          onFocus={() => showLabel(index)}
          onBlur={() => setLabel(undefined)}
        ><span aria-hidden="true" /></button>
      </li>)}
    </ol>
    {label && prompts[label.index] && <div className="cm-prompt-rail-label" aria-hidden="true" style={{ top: label.top }}>
      <span className="cm-prompt-rail-text">{prompts[label.index]!.label}</span>
    </div>}
  </nav>;
}
