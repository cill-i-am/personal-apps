/** Enforce the limit on the bytes delivered even without a Content-Length header. */
export const readBody = async function readBody(request: Request, limit: number) {
  const type = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (type !== "application/json") {
    return 415;
  }
  if (!request.body) {
    return 400;
  }
  const bytes = new Uint8Array(limit);
  let length = 0;
  for await (const chunk of request.body) {
    if (chunk.length > limit - length) {
      return 413;
    }
    bytes.set(chunk, length);
    length += chunk.length;
  }
  return bytes.subarray(0, length);
};
