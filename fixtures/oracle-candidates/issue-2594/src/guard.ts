import { isUser, make, count, run, User, Foo } from "./lib";
export function guard(x: unknown) { if (!isUser<User>(x)) return; }
export function plainGuard(x: unknown) { if (!isUser(x)) return; }
export function kind() { return typeof make<Foo>(1); }
export function neg() { return -count<number>(1); }
export function v() { void run<Foo>(); }
