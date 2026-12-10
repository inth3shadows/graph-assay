import type { Clock } from "../types";

export function ClocksPage() {
  const handleTick = (clock: Clock) => clock.id;
  return <div onClick={() => handleTick({ id: 1 })} />;
}
