import type { Timers } from "../../application/contracts/clock.ts";

export function systemTimers(): Timers {
  return {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
    clearInterval: (handle) => clearInterval(handle),
  };
}
