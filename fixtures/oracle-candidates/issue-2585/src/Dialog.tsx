import { useEffect, useState } from "react";
export function Dialog() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    function a(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);   // braceless if
    }
    function b() {
      setOpen(false);                            // plain statement
    }
    function c(e: KeyboardEvent) {
      if (e.key === "Escape") { setOpen(false); } // braced if
    }
    document.addEventListener("keydown", a);
    document.addEventListener("keyup", b);
    document.addEventListener("keypress", c);
  }, []);
  function d(e: KeyboardEvent) {
    if (e.key === "Escape") setOpen(false);       // braceless if, not in a callback
  }
  return <button onKeyDown={() => d}>{String(open)}</button>;
}
