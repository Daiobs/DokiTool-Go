/** Size of the file bytes that Fetch exposes to its reader. A CORS response
 * can expose Content-Length while hiding Content-Encoding. */
export function resolveDecodedLength(response, sourceSize = 0) {
  const encoding = response.headers.get("content-encoding")?.trim().toLowerCase();
  const identity = encoding === "identity" || (!encoding && response.type !== "cors");
  const length = identity ? Number(response.headers.get("content-length")) : 0;
  const declared = Number.isSafeInteger(length) && length > 0 ? length : 0;
  if (!Number.isSafeInteger(sourceSize) || sourceSize <= 0) {
    return { total: declared, totalIsExact: declared > 0 };
  }
  if (declared && declared !== sourceSize) throw new Error("下载长度与来源声明不一致");
  return { total: sourceSize, totalIsExact: declared > 0 };
}

export function decodedLength(response, sourceSize = 0) {
  return resolveDecodedLength(response, sourceSize).total;
}
