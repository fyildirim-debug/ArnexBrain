/**
 * Writes to the clipboard. The value may also be given as a Promise: Safari/iOS drops the user
 * gesture at the first await, so while the reveal request is pending the ClipboardItem gets the promise
 * and the clipboard write starts inside the click. If the value cannot be obtained (null or an error)
 * the clipboard is not touched at all; the previous content is not cleared. Returns true on success.
 */
export async function copyText(source: string | Promise<string | null>): Promise<boolean> {
  const clip = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  if (!clip) return false;
  if (typeof source === 'string') {
    try {
      await clip.writeText(source);
      return true;
    } catch {
      return false;
    }
  }
  const value = source.catch(() => null);
  if (typeof ClipboardItem !== 'undefined' && typeof clip.write === 'function') {
    try {
      const blob = value.then((v) => {
        if (v === null) throw new Error('no value');
        return new Blob([v], { type: 'text/plain' });
      });
      blob.catch(() => undefined); // no unhandled rejection warning if the ClipboardItem cannot be built
      await clip.write([new ClipboardItem({ 'text/plain': blob })]);
      return true;
    } catch {
      // Stop if there is no value; otherwise ClipboardItem may be unsupported, try the plain write
      if ((await value) === null) return false;
    }
  }
  const v = await value;
  if (v === null) return false;
  try {
    await clip.writeText(v);
    return true;
  } catch {
    return false;
  }
}
