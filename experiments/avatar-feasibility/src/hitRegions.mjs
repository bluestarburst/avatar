/** CSS client rectangles -> bounded top-left viewport points. No display pixels.
 * @param {Array<{x:number,y:number,width:number,height:number}>} rectangles
 * @param {{width:number,height:number}} viewport
 */
export function clipHitRegions(rectangles, viewport) {
  const { width, height } = viewport;
  if (![width, height].every(Number.isFinite) || width <= 0 || height <= 0 || width > 16384 || height > 16384) throw new Error('Invalid overlay viewport.');
  return rectangles.slice(0, 32).flatMap(({ x, y, width: w, height: h }) => {
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return [];
    const left = Math.max(0, x), top = Math.max(0, y);
    const right = Math.min(width, x + w), bottom = Math.min(height, y + h);
    return right > left && bottom > top ? [{ x: left, y: top, width: right - left, height: bottom - top }] : [];
  });
}
