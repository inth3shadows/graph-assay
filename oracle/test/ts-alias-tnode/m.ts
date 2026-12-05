// SPEC §5 `target-not-a-node`: the miss below has a node holding its definition, named as the definition
// (`a`), not as the call (`b`), so its cause is no-ref.
export function a(): number {
  return 1;
}
