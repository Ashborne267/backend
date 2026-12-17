import { FEE_DECIMALS, type FeeDisplay, type FeeStroops } from "./model.js";
export const I128_MAX = (1n << 127n) - 1n;
export class MierkhatError extends Error {
  constructor(
    public code: string,
    public copyKey: string,
    public retryable = false,
  ) {
    super(code);
  }
}
export function rawAmount(value: string, positive = true): bigint {
  if (!/^(0|[1-9][0-9]*)$/.test(value) || value.length > 39)
    throw new MierkhatError("BadAmount", "input.invalid");
  const n = BigInt(value);
  if (n > I128_MAX) throw new MierkhatError("Overflow", "input.too_large");
  if (positive && n === 0n) throw new MierkhatError("Zero", "input.positive");
  return n;
}
export interface FormatAmountOptions {
  /** Enable thousands grouping on the integer part for display. */
  group?: boolean;
  /** Thousands separator used when `group` is enabled (defaults to `","`). */
  separator?: string;
}
export interface AmountValue {
  raw: string;
  decimals: number;
}
function assertDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 38)
    throw new MierkhatError("Decimals", "input.invalid");
}
function parseDecimalAmount(
  text: string,
  decimals: number,
  positive: boolean,
): string {
  assertDecimals(decimals);
  const value = text.trim();
  if (value.length > 80) throw new MierkhatError("Overflow", "input.too_large");
  if (!/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(value))
    throw new MierkhatError("BadAmount", "input.invalid");
  const [whole = "", fraction = ""] = value.split(".");
  if (fraction.length > decimals)
    throw new MierkhatError("Precision", "input.precision");
  const raw =
    BigInt(whole) * 10n ** BigInt(decimals) +
    BigInt(fraction.padEnd(decimals, "0") || "0");
  rawAmount(raw.toString(), positive);
  return raw.toString();
}
/** Parse a strictly positive decimal string into an exact integer string for signing flows. */
export function parseAmount(text: string, decimals: number): string {
  return parseDecimalAmount(text, decimals, true);
}
/** Parse a non-negative decimal string (including zero) into an exact integer string for read-only display use. */
export function parseDisplayAmount(text: string, decimals: number): string {
  return parseDecimalAmount(text, decimals, false);
}
export function formatAmount(
  value: string,
  decimals: number,
  options?: FormatAmountOptions,
): string {
  rawAmount(value, false);
  assertDecimals(decimals);
  const separator = options?.separator ?? ",";
  if (options?.group && (separator.length === 0 || /[0-9.-]/.test(separator)))
    throw new MierkhatError("BadAmount", "input.invalid");
  const digits = decimals ? value.padStart(decimals + 1, "0") : value;
  const whole = decimals ? digits.slice(0, -decimals) : digits;
  const fraction = decimals ? digits.slice(-decimals).replace(/0+$/, "") : "";
  const formattedWhole = options?.group
    ? whole.replace(/\B(?=(\d{3})+(?!\d))/g, separator)
    : whole;
  return formattedWhole + (fraction ? "." + fraction : "");
}
/** Compare two exact raw/decimal amount pairs using integer arithmetic. */
export function compareAmount(a: AmountValue, b: AmountValue): -1 | 0 | 1 {
  const aVal = rawAmount(a.raw, false);
  const bVal = rawAmount(b.raw, false);
  assertDecimals(a.decimals);
  assertDecimals(b.decimals);
  const scale = a.decimals - b.decimals;
  const left = scale < 0 ? aVal * 10n ** BigInt(-scale) : aVal;
  const right = scale > 0 ? bVal * 10n ** BigInt(scale) : bVal;
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}
export function toFeeStroops(value: string): FeeStroops {
  rawAmount(value, false);
  return value as FeeStroops;
}
export function formatFeeStroops(value: FeeStroops | string): string {
  return formatAmount(toFeeStroops(value), FEE_DECIMALS);
}
export function feeDisplay(value: FeeStroops | string): FeeDisplay {
  const stroops = toFeeStroops(value);
  return {
    stroops,
    xlm: formatAmount(stroops, FEE_DECIMALS),
    decimals: FEE_DECIMALS,
    unit: "XLM",
  };
}
