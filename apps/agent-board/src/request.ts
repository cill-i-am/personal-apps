import { reject } from "./fault.ts";

/** Limit actual streamed bytes even if a caller omits or lies about Content-Length. */
export const readJson = async (message: Request | Response, maximum: number) => {
  const claimed = message.headers.get("content-length");
  if (claimed !== null && Number(claimed) > maximum) {
    return reject(413, "request too large");
  }
  const reader = message.body?.getReader();
  if (reader === undefined) {
    return reject(400, "missing body");
  }
  let size = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let payload = "";
  try {
    for (;;) {
      // oxlint-disable-next-line eslint/no-await-in-loop
      const part = await reader.read();
      if (part.done) {
        break;
      }
      const chunk: unknown = part.value;
      if (!(chunk instanceof Uint8Array)) {
        return reject(400, "invalid body");
      }
      size += chunk.byteLength;
      if (size > maximum) {
        // oxlint-disable-next-line eslint/no-await-in-loop
        await reader.cancel();
        return reject(413, "request too large");
      }
      payload += decoder.decode(chunk, { stream: true });
    }
    payload += decoder.decode();
    const result: unknown = JSON.parse(payload);
    return result;
  } finally {
    reader.releaseLock();
  }
};
