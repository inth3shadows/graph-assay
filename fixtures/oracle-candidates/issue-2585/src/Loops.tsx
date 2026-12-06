import { useState } from "react";
export function Loops(xs: number[]) {
  const [open, setOpen] = useState(false);
  function w() { while (xs.length > 99) setOpen(false); }
  function f() { for (const x of xs) setOpen(x > 0); }
  function g() { if (open) { setOpen(false); } else setOpen(true); }
  return [w, f, g];
}
