export function brierUnits(xBps: number, oBps: number): number {
  return (xBps - oBps) ** 2;
}
