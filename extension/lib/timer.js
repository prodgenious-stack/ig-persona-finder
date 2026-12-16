const worker = new Worker(new URL("./timer-worker.js", import.meta.url));
const pending = new Map();
let nextId = 0;

worker.onmessage = (e) => {
  pending.get(e.data)?.();
  pending.delete(e.data);
};

export function sleep(ms) {
  return new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    worker.postMessage({ id, ms });
  });
}

export const randomBetween = (min, max) => min + Math.random() * (max - min);
