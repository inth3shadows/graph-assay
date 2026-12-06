import { createRoot, type Root } from "react-dom/client";
let modRoot: Root;
export function a1(el: HTMLElement) { modRoot = createRoot(el); modRoot.render(<div />); }

export function outer(el: HTMLElement) {
  let popupRoot: Root | null = null;
  function renderPopup() { popupRoot!.render(<div />); }
  popupRoot = createRoot(el);
  return renderPopup;
}
