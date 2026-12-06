import { createRoot } from "react-dom/client";
export function mount(el: HTMLElement) {
  const r = createRoot(el);
  r.render(<div />);
}
