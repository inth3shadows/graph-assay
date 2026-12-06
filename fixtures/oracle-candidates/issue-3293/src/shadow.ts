// src/shadow.ts
import type { Root } from "react-dom/client";
import { makeOther } from "./Other";

let ob: Root | null = null;

// The nearer `ob` holds an Other in every function below.
export function firstDeclarator() { const ob = makeOther(); ob.paint(); }
export function laterDeclarator() { let n = 0, ob = makeOther(); ob.paint(); }
export function declaratorBelow() {
  const a = 1,
    ob = makeOther();
  ob.paint();
}
export function destructured(o: any) { const { ob } = { ob: makeOther() }; ob.paint(); }
export function destructDefault(o: any) { const { ob = makeOther() } = o; ob.paint(); }
