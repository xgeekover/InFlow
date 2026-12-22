import { coerceInt64, coerceUInt64, DataType, Variant, VariantArrayType } from 'node-opcua';
import { plain } from '../plain.ts';

const INTEGERS = new Set([
  DataType.SByte,
  DataType.Byte,
  DataType.Int16,
  DataType.UInt16,
  DataType.Int32,
  DataType.UInt32,
]);

function scalar(type: DataType, value: unknown): unknown {
  if (type === DataType.Boolean) {
    if (typeof value === 'boolean') return value;
    if (/^(true|1)$/i.test(String(value))) return true;
    if (/^(false|0)$/i.test(String(value))) return false;
    throw new Error(`"${value}" is not a Boolean`);
  }
  if (INTEGERS.has(type) || type === DataType.Float || type === DataType.Double) {
    const n = Number(value);
    if (value === '' || value === null || Number.isNaN(n)) throw new Error(`"${value}" is not a number`);
    if (INTEGERS.has(type) && !Number.isInteger(n)) throw new Error(`"${value}" is not an integer`);
    return n;
  }
  if (type === DataType.Int64) return coerceInt64(String(value));
  if (type === DataType.UInt64) return coerceUInt64(String(value));
  if (type === DataType.DateTime) {
    const d = new Date(value as string);
    if (Number.isNaN(d.getTime())) throw new Error(`"${value}" is not a date`);
    return d;
  }
  return typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value ?? '');
}

export function toVariant(type: DataType, value: unknown): Variant {
  if (Array.isArray(value))
    return new Variant({ dataType: type, arrayType: VariantArrayType.Array, value: value.map((v) => scalar(type, v)) });
  return new Variant({ dataType: type, arrayType: VariantArrayType.Scalar, value: scalar(type, value) });
}

export function fromVariant(variant: Variant | undefined): unknown {
  if (!variant || variant.dataType === DataType.Null) return null;
  const { value, dataType } = variant;
  // 64-bit integers arrive as [high, low].
  const big = (v: [number, number]) => {
    const n = (BigInt(v[0]) << 32n) | BigInt(v[1] >>> 0);
    return plain(dataType === DataType.Int64 ? BigInt.asIntN(64, n) : BigInt.asUintN(64, n));
  };
  if (dataType === DataType.Int64 || dataType === DataType.UInt64)
    return variant.arrayType === VariantArrayType.Array
      ? (value as [number, number][]).map(big)
      : big(value as [number, number]);
  if (ArrayBuffer.isView(value) && !(value instanceof Uint8Array))
    return Array.from(value as unknown as ArrayLike<number>);
  if (dataType === DataType.LocalizedText) return (value as { text?: string } | null)?.text ?? null;
  return plain(value);
}
