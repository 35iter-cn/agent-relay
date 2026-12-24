
export function createRunHandles() {
  const running = new Set();
  const notes = new Map();
  const runtimeInbounds = new Map();
  const children = new Map();
  const stallTimers = new Map();
  const sessionJobHandlers = new Map();
  const progressPromises = new Map();
  const lastDeliveredText = new Map();
  return { running, notes, runtimeInbounds, children, stallTimers, sessionJobHandlers, progressPromises, lastDeliveredText };
}
