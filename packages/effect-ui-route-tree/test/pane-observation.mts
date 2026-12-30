export const frames = async () => {
  const { promise, resolve } = Promise.withResolvers<number>();
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      resolve(1);
    });
  });
  await promise;
};
export const observeTrace = (element: EventTarget, content: Element) => {
  const trace: {
    targets: unknown[];
    disconnects: number;
    scrolls: number[][];
    element: EventTarget;
    content: Element;
    error?: unknown;
    deliver?: () => void;
  } = { targets: [], disconnects: 0, scrolls: [], element, content };
  Object.assign(document, { pane: trace });
  return trace;
};
declare global {
  var paneListeners: () => Promise<string[]>;
}
export const listeners = async () => await globalThis.paneListeners();
