'use client';

import { useId, useState, type ReactNode } from 'react';

/**
 * The app's tooltip: a dark bubble shown as soon as the pointer enters or the
 * element takes keyboard focus. Use it instead of the native `title`, which
 * the browser shows late, cannot be styled and never shows on focus.
 */
export function Tooltip({ text, side = 'above', wrap = false, children }: {
  text: string;
  /** Where the bubble opens; `below` for elements at the top of the page. */
  side?: 'above' | 'below';
  /** Let a sentence wrap instead of running on one line (ids stay on one line). */
  wrap?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const show = () => setOpen(true);
  const hide = () => setOpen(false);
  return (
    <span
      className="relative inline-flex"
      tabIndex={0}
      aria-describedby={open ? id : undefined}
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocus={show}
      onBlur={hide}
    >
      {children}
      {open && (
        <span
          role="tooltip"
          id={id}
          data-testid="tooltip"
          className={`absolute left-1/2 -translate-x-1/2 px-3 py-2 bg-gray-800 text-white text-xs font-[400] normal-case tracking-normal rounded-[8px] shadow-lg z-50 ${
            side === 'above' ? 'bottom-full mb-2' : 'top-full mt-2'
          } ${wrap ? 'w-max max-w-[260px] whitespace-normal text-left leading-snug' : 'whitespace-nowrap'}`}
        >
          {text}
          <span
            aria-hidden
            className={`absolute left-1/2 -translate-x-1/2 w-0 h-0 border-l-4 border-r-4 border-transparent ${
              side === 'above' ? 'top-full border-t-4 border-t-gray-800' : 'bottom-full border-b-4 border-b-gray-800'
            }`}
          />
        </span>
      )}
    </span>
  );
}
