import { createRoot, type Root } from "react-dom/client";
let root: Root | null = null;
export function showPopup(el: HTMLElement) {
  if (!root) root = createRoot(el);
  root.render(<div />);
}
