/**
 * Creator account isolation + configurable usage-plan / ledger skeleton (phase 4).
 * Browser-safe: no node:fs. Import via `@ai-drama/domain/creator-account-plan`.
 *
 * Unit prices stay configurable and may be empty. Empty / unknown amounts display as 「尚未计价」.
 * No locked RMB prices, membership tiers, payment channels, or card storage.
 */

/** Well-known legacy owner seeded by 20261118000100_creator_account_plan on the earliest workspace. */
export const LEGACY_OWNER_ACCOUNT_ID = "a0000000-0000-4000-8000-000000000001";
export const LEGACY_OWNER_USERNAME = "legacy-owner";

/**
 * Personal owner for the bootstrap site operator. Distinct from the shared legacy bucket, so new works are not
 * treated as unclaimed history and are not visible as another administrator's personal works.
 */
export const BOOTSTRAP_OPERATOR_OWNER_ID = "a0000000-0000-4000-8000-000000000002";

const STAFF_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function fnvBytes(text: string): Uint8Array {
  let h1 = 0xcbf29ce484222325n;
  let h2 = 0x84222325cbf29ce4n;
  const prime = 0x100000001b3n;
  const mask = (1n << 64n) - 1n;
  for (const byte of new TextEncoder().encode(text)) {
    h1 = ((h1 ^ BigInt(byte)) * prime) & mask;
    h2 = ((h2 ^ BigInt(byte)) * prime) & mask;
  }
  const out = new Uint8Array(16);
  for (let index = 0; index < 8; index += 1) {
    out[index] = Number((h1 >> BigInt(8 * (7 - index))) & 0xffn);
    out[index + 8] = Number((h2 >> BigInt(8 * (7 - index))) & 0xffn);
  }
  return out;
}

/** Stable personal owner id for one staff account. Version nibble 5 keeps it distinct from random v4 account ids. */
export function staffPersonalOwnerId(staffId: string): string {
  if (!STAFF_ID.test(staffId)) throw new Error("STAFF_ID_INVALID");
  const bytes = fnvBytes(`ai-drama-studio:staff-personal-owner:${staffId.toLowerCase()}`);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function isOperatorPersonalOwnerId(id: string): boolean {
  return id.toLowerCase() === BOOTSTRAP_OPERATOR_OWNER_ID
    || /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
}

/** Login name of an operator personal anchor. Not a creator the directory can enable. */
export function operatorPersonalUsername(ownerId: string): string {
  return `op.${ownerId.toLowerCase().replaceAll("-", "")}`;
}

export type CreatorAccountRole = "operator" | "creator";
export type CreatorLedgerStatus = "pending_price" | "posted";
export type CreatorLedgerEntryKind = "debit" | "credit" | "adjustment";
export type CreatorPlanEntitlementStatus = "active" | "exhausted" | "unpriced";

/** Honest amount label when a unit price is missing or billing is still unknown. */
export function formatCreatorPlanUnpricedAmount(): string {
  return "尚未计价";
}

export function formatCreatorPlanUnitPrice(input: {
  unitPriceAmount: string | number | null | undefined;
  unitPriceCurrency?: string | null;
}): string {
  if (input.unitPriceAmount === null || input.unitPriceAmount === undefined || input.unitPriceAmount === "") {
    return formatCreatorPlanUnpricedAmount();
  }
  const amount = typeof input.unitPriceAmount === "number"
    ? input.unitPriceAmount
    : Number(input.unitPriceAmount);
  if (!Number.isFinite(amount)) return formatCreatorPlanUnpricedAmount();
  const currency = input.unitPriceCurrency?.trim();
  return currency ? `${String(amount)} ${currency}` : String(amount);
}

export function formatCreatorPlanRemaining(input: {
  remainingUnits: string | number | null | undefined;
  unitLabel?: string | null;
  entitlementStatus?: CreatorPlanEntitlementStatus | string | null;
  unitPriceAmount?: string | number | null;
}): string {
  if (input.entitlementStatus === "unpriced"
    || input.remainingUnits === null
    || input.remainingUnits === undefined
    || input.unitPriceAmount === null
    || input.unitPriceAmount === undefined
    || input.unitPriceAmount === "") {
    return `余量 ${formatCreatorPlanUnpricedAmount()}`;
  }
  const units = typeof input.remainingUnits === "number"
    ? input.remainingUnits
    : Number(input.remainingUnits);
  if (!Number.isFinite(units)) return `余量 ${formatCreatorPlanUnpricedAmount()}`;
  const label = input.unitLabel?.trim() || "unit";
  return `余量 ${String(units)} ${label}`;
}

export function formatCreatorLedgerStatus(status: CreatorLedgerStatus | string): string {
  if (status === "posted") return "已入账";
  if (status === "pending_price") return "待计价";
  return formatCreatorPlanUnpricedAmount();
}

export function formatCreatorLedgerAmount(input: {
  status: CreatorLedgerStatus | string;
  amountDecimal?: string | number | null;
  currency?: string | null;
}): string {
  if (input.status !== "posted"
    || input.amountDecimal === null
    || input.amountDecimal === undefined
    || input.amountDecimal === "") {
    return formatCreatorPlanUnpricedAmount();
  }
  const amount = typeof input.amountDecimal === "number"
    ? input.amountDecimal
    : Number(input.amountDecimal);
  if (!Number.isFinite(amount)) return formatCreatorPlanUnpricedAmount();
  const currency = input.currency?.trim();
  return currency ? `${String(amount)} ${currency}` : String(amount);
}

/**
 * Traceable ledger row summary for creator-visible history.
 * Always names account, work/task, time, usage, and status — never invents an amount.
 */
export function formatCreatorLedgerRecord(input: {
  accountId: string;
  projectId?: string | null;
  taskKey?: string | null;
  occurredAt: string;
  usageSummary: string;
  status: CreatorLedgerStatus | string;
  amountDecimal?: string | number | null;
  currency?: string | null;
  entryKind: CreatorLedgerEntryKind | string;
}): string {
  const work = input.projectId?.trim() || input.taskKey?.trim() || "无关联作品";
  const task = input.taskKey?.trim() ? `任务 ${input.taskKey.trim()}` : "任务 无";
  return [
    `账户 ${input.accountId}`,
    `作品 ${work}`,
    task,
    `时间 ${input.occurredAt}`,
    `用量 ${input.usageSummary}`,
    `状态 ${formatCreatorLedgerStatus(input.status)}`,
    `金额 ${formatCreatorLedgerAmount(input)}`,
    `类型 ${input.entryKind}`,
  ].join("；");
}

/**
 * A billing action may write the ledger only after explicit confirmation.
 * Unconfirmed clicks must not post; unknown fees must not auto-resend.
 */
export function mayPostCreatorLedgerEntry(input: {
  confirmed: boolean;
  feeKnown?: boolean;
}): boolean {
  return input.confirmed === true;
}

/** Unconfirmed or fee-unknown requests are not billed failures to retry. */
export function unconfirmedCreatorBillingIsBilledFailure(): boolean {
  return false;
}

export function mayAutoResendCreatorBillingWhenUnconfirmedOrUnpriced(): boolean {
  return false;
}

/** Cross-account project access: prefer opaque 404 over a revealing 403. */
export function creatorCrossAccountAccessStatus(): 404 {
  return 404;
}

export function creatorCrossAccountNotFoundMessage(): string {
  return "Project not found";
}
