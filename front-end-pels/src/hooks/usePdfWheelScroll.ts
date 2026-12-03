import { useEffect, useRef, type RefObject } from 'react';

export function usePdfWheelScroll(ref: RefObject<HTMLDivElement | null>, onPage: (direction: number) => void) {
  const onPageRef = useRef(onPage);
  onPageRef.current = onPage;
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    let lastPageMove = 0;
    const onWheel = (event: WheelEvent) => {
      const target = event.target;
      if (event.ctrlKey || event.metaKey || event.altKey || (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"]'))) return;
      if (event.shiftKey) {
        const delta = event.deltaY || event.deltaX;
        if (!delta) return;
        const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1;
        event.preventDefault();
        element.scrollTop += delta * scale;
        return;
      }
      if (!event.deltaY) return;
      event.preventDefault();
      const now = Date.now();
      if (now - lastPageMove < 400) return;
      lastPageMove = now;
      onPageRef.current(event.deltaY > 0 ? 1 : -1);
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, [ref]);
}
