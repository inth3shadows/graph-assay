import { createRoot, type Root } from "react-dom/client";
export function mount3(el: HTMLElement) {
  const r: Root = createRoot(el);
  r.render(<div />);
}
export function mount4(root: Root) {
  root.render(<div />);
}
