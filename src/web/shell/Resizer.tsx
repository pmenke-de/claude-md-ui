import { useRef } from 'react';

/** Vertical drag handle; reports the new width of the column on its `side`. */
export function Resizer({
  side,
  width,
  min,
  max,
  onResize,
  onCommit,
}: {
  side: 'left' | 'right';
  width: number;
  min: number;
  max: number;
  onResize: (width: number) => void;
  onCommit: () => void;
}) {
  const start = useRef<{ x: number; width: number } | null>(null);
  const clamp = (value: number) => Math.max(min, Math.min(max, value));
  return (
    <div
      className="resizer"
      role="separator"
      aria-orientation="vertical"
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        start.current = { x: event.clientX, width };
        document.body.classList.add('is-resizing');
      }}
      onPointerMove={(event) => {
        if (!start.current) return;
        const delta = event.clientX - start.current.x;
        onResize(clamp(start.current.width + (side === 'left' ? delta : -delta)));
      }}
      onPointerUp={() => {
        start.current = null;
        document.body.classList.remove('is-resizing');
        onCommit();
      }}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 40 : 10;
        if (event.key === 'ArrowLeft') onResize(clamp(width + (side === 'left' ? -step : step)));
        else if (event.key === 'ArrowRight') onResize(clamp(width + (side === 'left' ? step : -step)));
        else return;
        event.preventDefault();
        onCommit();
      }}
    />
  );
}
