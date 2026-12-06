export interface CastToArrayBuffer {
  toArrayBuffer(): ArrayBuffer;
}

export type CanCastToArrayBuffer = ArrayBuffer | CastToArrayBuffer;

export interface CreateOptions {
  validate?: boolean;
}

export interface UnionType {
  type: string;
  value: any;
}

export type Byte32Type = CanCastToArrayBuffer;

export type Uint128Type = CanCastToArrayBuffer;

export type BytesType = CanCastToArrayBuffer;

export type BytesOptType = BytesType | undefined;

export interface TokenCellType {
  owner_lock_hash: Byte32Type;
  amount: Uint128Type;
}

export type TokenCellVecType = TokenCellType[];

export interface TokenMetadataType {
  name: BytesType;
  symbol: BytesType;
  decimals: CanCastToArrayBuffer;
  description?: BytesType;
}

export type TokenMetadataVecType = TokenMetadataType[];

export interface MintType {
  to_lock_hash: Byte32Type;
  amount: Uint128Type;
}

export interface BurnType {
  amount: Uint128Type;
}

export type TokenActionType =
	|{ type: "Mint", value: MintType }
	|{ type: "Burn", value: BurnType }
	|{ type: "TokenCellVec", value: TokenCellVecType };

export function SerializeByte32(value: CanCastToArrayBuffer): ArrayBuffer;
export class Byte32 {
  constructor(reader: CanCastToArrayBuffer, options?: CreateOptions);
  validate(compatible?: boolean): void;
  indexAt(i: number): number;
  raw(): ArrayBuffer;
  static size(): Number;
}

export function SerializeUint128(value: CanCastToArrayBuffer): ArrayBuffer;
export class Uint128 {
  constructor(reader: CanCastToArrayBuffer, options?: CreateOptions);
  validate(compatible?: boolean): void;
  indexAt(i: number): number;
  raw(): ArrayBuffer;
  static size(): Number;
}

export function SerializeBytes(value: CanCastToArrayBuffer): ArrayBuffer;
export class Bytes {
  constructor(reader: CanCastToArrayBuffer, options?: CreateOptions);
  validate(compatible?: boolean): void;
  indexAt(i: number): number;
  raw(): ArrayBuffer;
  length(): number;
}

export function SerializeBytesOpt(value: BytesType | null): ArrayBuffer;
export class BytesOpt {
  constructor(reader: CanCastToArrayBuffer, options?: CreateOptions);
  validate(compatible?: boolean): void;
  value(): Bytes;
  hasValue(): boolean;
}

export function SerializeTokenCell(value: TokenCellType): ArrayBuffer;
export class TokenCell {
  constructor(reader: CanCastToArrayBuffer, options?: CreateOptions);
  validate(compatible?: boolean): void;
  static size(): Number;
  getOwnerLockHash(): Byte32;
  getAmount(): Uint128;
}

export function SerializeTokenCellVec(value: Array<TokenCellType>): ArrayBuffer;
export class TokenCellVec {
  constructor(reader: CanCastToArrayBuffer, options?: CreateOptions);
  validate(compatible?: boolean): void;
  indexAt(i: number): TokenCell;
  length(): number;
}

export function SerializeTokenMetadata(value: TokenMetadataType): ArrayBuffer;
export class TokenMetadata {
  constructor(reader: CanCastToArrayBuffer, options?: CreateOptions);
  validate(compatible?: boolean): void;
  getName(): Bytes;
  getSymbol(): Bytes;
  getDecimals(): number;
  getDescription(): BytesOpt;
}

export function SerializeTokenMetadataVec(value: Array<TokenMetadataType>): ArrayBuffer;
export class TokenMetadataVec {
  constructor(reader: CanCastToArrayBuffer, options?: CreateOptions);
  validate(compatible?: boolean): void;
  indexAt(i: number): TokenMetadata;
  length(): number;
}

export function SerializeMint(value: MintType): ArrayBuffer;
export class Mint {
  constructor(reader: CanCastToArrayBuffer, options?: CreateOptions);
  validate(compatible?: boolean): void;
  static size(): Number;
  getToLockHash(): Byte32;
  getAmount(): Uint128;
}

export function SerializeBurn(value: BurnType): ArrayBuffer;
export class Burn {
  constructor(reader: CanCastToArrayBuffer, options?: CreateOptions);
  validate(compatible?: boolean): void;
  static size(): Number;
  getAmount(): Uint128;
}

export function SerializeTokenAction(value: TokenActionType): ArrayBuffer;
export class TokenAction {
  constructor(reader: CanCastToArrayBuffer, options?: CreateOptions);
  validate(compatible?: boolean): void;
  unionType(): string;
  value(): any;
}

