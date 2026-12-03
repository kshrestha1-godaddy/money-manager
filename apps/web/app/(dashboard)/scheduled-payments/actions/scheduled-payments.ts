"use server";

import {
  computeNextScheduledAt,
  endOfCalendarDateInTimezone,
} from "../../../utils/scheduledPaymentTime";
import { SUPPORTED_CURRENCIES } from "../../../utils/currency";
import { revalidatePath } from "next/cache";
import { getServerSession } from "next-auth";
import prisma from "@repo/db/client";
import { Prisma, RecurringFrequency, ScheduledPaymentResolution } from "@prisma/client";
import { authOptions } from "../../../lib/auth";
import { getUserIdFromSession } from "../../../utils/auth";
import { createExpenseInTransaction } from "../../../utils/createExpenseInTransaction";
import { autoBookmarkHighValueTransaction } from "../../../utils/autoBookmarkUtils";
import { Expense, Category } from "../../../types/financial";
import { ScheduledPaymentItem } from "../../../types/scheduled-payment";
import { AccountInterface } from "../../../types/accounts";
import { requireAppLockPassword } from "../../../lib/security/require-app-lock-password";
import { convertForDisplayWithDbRates } from "../../../utils/currencyDisplayServer";
import { financialWriteErrorMessage } from "../../../utils/financial-write-errors";
import { getLockedLedgerCurrency } from "../../../utils/ledgerCurrency";
import { applyContributionToInvestmentInTransaction } from "../../investments/actions/investments";

function mapAccount(a: {
  id: number;
  holderName: string;
  accountNumber: string;
  branchCode: string;
  bankName: string;
  branchName: string;
  bankAddress: string;
  accountType: string;
  mobileNumbers: string[];
  branchContacts: string[];
  swift: string;
  bankEmail: string;
  accountOpeningDate: Date;
  securityQuestion: string[];
  balance: unknown;
  userId: number;
  createdAt: Date;
  updatedAt: Date;
}): AccountInterface {
  return {
    ...a,
    balance: parseFloat(String(a.balance)),
    accountOpeningDate: new Date(a.accountOpeningDate),
  };
}

function toScheduledPaymentItem(row: {
  id: number;
  title: string;
  description: string | null;
  amount: unknown;
  currency: string;
  scheduledAt: Date;
  categoryId: number;
  accountId: number | null;
  userId: number;
  tags: string[];
  notes: string | null;
  isRecurring: boolean;
  recurringFrequency: RecurringFrequency | null;
  resolution: ScheduledPaymentResolution | null;
  resolvedAt: Date | null;
  createdExpenseId: number | null;
  investmentId: number | null;
  createdAt: Date;
  updatedAt: Date;
  category: Category & { type: string };
  account: Parameters<typeof mapAccount>[0] | null;
  investment?: { id: number; name: string; type: string } | null;
}): ScheduledPaymentItem {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    amount: parseFloat(String(row.amount)),
    currency: row.currency,
    scheduledAt: new Date(row.scheduledAt),
    categoryId: row.categoryId,
    category: row.category as Category,
    accountId: row.accountId,
    account: row.account ? mapAccount(row.account) : null,
    userId: row.userId,
    tags: row.tags || [],
    notes: row.notes,
    isRecurring: row.isRecurring,
    recurringFrequency: row.recurringFrequency,
    resolution: row.resolution,
    resolvedAt: row.resolvedAt ? new Date(row.resolvedAt) : null,
    createdExpenseId: row.createdExpenseId,
    investmentId: row.investmentId ?? null,
    investment: row.investment
      ? { id: row.investment.id, name: row.investment.name, type: row.investment.type }
      : null,
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
  };
}

async function createNextRecurringOccurrence(
  source: {
    title: string;
    description: string | null;
    amount: unknown;
    currency: string;
    scheduledAt: Date;
    categoryId: number;
    accountId: number | null;
    userId: number;
    tags: string[];
    notes: string | null;
    isRecurring: boolean;
    recurringFrequency: RecurringFrequency | null;
    investmentId?: number | null;
  },
  tx: Prisma.TransactionClient
) {
  if (!source.isRecurring || !source.recurringFrequency) return;
  const user = await tx.user.findUnique({ where: { id: source.userId }, select: { timezone: true } });
  const timezone = user?.timezone ?? "UTC";
  const nextAt = computeNextScheduledAt(source.scheduledAt, source.recurringFrequency, timezone);

  // Investment contribution series require a linked target with a completion date.
  if (source.investmentId != null) {
    const linked = await tx.investment.findFirst({
      where: { id: source.investmentId, userId: source.userId },
      select: {
        investmentTargetId: true,
        investmentTarget: { select: { targetCompletionDate: true } },
      },
    });
    // Target deleted/unlinked → stop the series (do not recur forever).
    if (!linked?.investmentTargetId || !linked.investmentTarget?.targetCompletionDate) {
      return;
    }
    const completionEnd = endOfCalendarDateInTimezone(
      new Date(linked.investmentTarget.targetCompletionDate),
      timezone
    );
    if (nextAt.getTime() > completionEnd.getTime()) return;
  }

  await tx.scheduledPayment.create({
    data: {
      title: source.title,
      description: source.description,
      amount: source.amount as never,
      currency: source.currency,
      scheduledAt: nextAt,
      categoryId: source.categoryId,
      accountId: source.accountId,
      userId: source.userId,
      tags: source.tags,
      notes: source.notes,
      isRecurring: true,
      recurringFrequency: source.recurringFrequency,
      investmentId: source.investmentId ?? null,
    },
  });
}

const includeRelations = {
  category: true,
  account: true,
  investment: { select: { id: true, name: true, type: true } },
} as const;

export async function getScheduledPayments(): Promise<ScheduledPaymentItem[]> {
  const session = await getServerSession(authOptions);
  if (!session) throw new Error("Unauthorized");
  const userId = getUserIdFromSession(session.user.id);

  const rows = await prisma.scheduledPayment.findMany({
    where: { userId },
    include: includeRelations,
    orderBy: [{ scheduledAt: "desc" }],
  });

  return rows.map((r) => toScheduledPaymentItem(r as never));
}

/** All scheduled payments linked to an investment (completed + open), for the investment view. */
export async function getScheduledPaymentsForInvestment(
  investmentId: number
): Promise<ScheduledPaymentItem[]> {
  const session = await getServerSession(authOptions);
  if (!session) throw new Error("Unauthorized");
  const userId = getUserIdFromSession(session.user.id);

  if (!Number.isSafeInteger(investmentId) || investmentId <= 0) {
    throw new Error("Invalid investment");
  }

  const owned = await prisma.investment.findFirst({
    where: { id: investmentId, userId },
    select: { id: true },
  });
  if (!owned) throw new Error("Investment not found");

  const rows = await prisma.scheduledPayment.findMany({
    where: { userId, investmentId },
    include: includeRelations,
    orderBy: [{ scheduledAt: "asc" }],
  });

  return rows.map((r) => toScheduledPaymentItem(r as never));
}

/** Due items: scheduled time has passed and user has not accepted or rejected yet. */
export async function getDueScheduledPaymentsPending(): Promise<ScheduledPaymentItem[]> {
  const session = await getServerSession(authOptions);
  if (!session) throw new Error("Unauthorized");
  const userId = getUserIdFromSession(session.user.id);
  const now = new Date();

  const rows = await prisma.scheduledPayment.findMany({
    where: {
      userId,
      resolution: null,
      scheduledAt: { lte: now },
    },
    include: includeRelations,
    orderBy: { scheduledAt: "asc" },
  });

  return rows.map((r) => toScheduledPaymentItem(r as never));
}

/**
 * Previously accepted occurrences that belong to the same recurring series as `id`.
 * Only returns results when the current payment is still unresolved (scheduled).
 */
export async function getAcceptedRecurringHistory(
  id: number
): Promise<ScheduledPaymentItem[]> {
  const session = await getServerSession(authOptions);
  if (!session) throw new Error("Unauthorized");
  const userId = getUserIdFromSession(session.user.id);

  const current = await prisma.scheduledPayment.findFirst({
    where: { id, userId },
  });
  if (!current) throw new Error("Scheduled payment not found");
  if (!current.isRecurring || !current.recurringFrequency) return [];
  if (current.resolution !== null) return [];

  const rows = await prisma.scheduledPayment.findMany({
    where: {
      userId,
      id: { not: id },
      resolution: ScheduledPaymentResolution.ACCEPTED,
      isRecurring: true,
      recurringFrequency: current.recurringFrequency,
      ...(current.investmentId != null
        ? { investmentId: current.investmentId }
        : {
            title: current.title,
            categoryId: current.categoryId,
            accountId: current.accountId,
            currency: current.currency,
            investmentId: null,
          }),
    },
    include: includeRelations,
    orderBy: { scheduledAt: "desc" },
  });

  return rows.map((r) => toScheduledPaymentItem(r as never));
}

export interface CreateScheduledPaymentInput {
  title: string;
  description?: string;
  amount: number;
  currency: string;
  scheduledAt: Date;
  categoryId: number;
  accountId: number | null;
  tags?: string[];
  notes?: string;
  isRecurring?: boolean;
  recurringFrequency?: RecurringFrequency;
  investmentId?: number | null;
}

function validateScheduledPaymentInput(input: CreateScheduledPaymentInput) {
  if (!input || typeof input !== "object") throw new Error("Invalid scheduled payment");
  if (typeof input.title !== "string" || !input.title.trim()) {
    throw new Error("Title is required");
  }
  if (typeof input.amount !== "number" || !Number.isFinite(input.amount) || input.amount <= 0) {
    throw new Error("Amount must be a positive finite number");
  }
  if (!SUPPORTED_CURRENCIES.some(currency => currency === input.currency)) {
    throw new Error("Unsupported currency");
  }
  if (!(input.scheduledAt instanceof Date) || !Number.isFinite(input.scheduledAt.getTime())) {
    throw new Error("Invalid scheduled date and time");
  }
  if (!Number.isSafeInteger(input.categoryId) || input.categoryId <= 0) {
    throw new Error("Invalid expense category");
  }
  if (input.accountId !== null && (!Number.isSafeInteger(input.accountId) || input.accountId <= 0)) {
    throw new Error("Invalid account");
  }
  if (input.isRecurring !== undefined && typeof input.isRecurring !== "boolean") {
    throw new Error("Invalid recurring setting");
  }
  const frequencies: readonly string[] = ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"];
  if ((input.isRecurring && !input.recurringFrequency) ||
      (input.recurringFrequency !== undefined && !frequencies.includes(input.recurringFrequency))) {
    throw new Error("Select a valid recurring frequency");
  }
  for (const field of ["description", "notes"] as const) {
    if (input[field] !== undefined && typeof input[field] !== "string") {
      throw new Error(`Invalid ${field}`);
    }
  }
  if (input.tags !== undefined && (!Array.isArray(input.tags) || input.tags.some(tag => typeof tag !== "string"))) {
    throw new Error("Tags must be a list of strings");
  }
  if (
    input.investmentId !== undefined &&
    input.investmentId !== null &&
    (!Number.isSafeInteger(input.investmentId) || input.investmentId <= 0)
  ) {
    throw new Error("Invalid investment");
  }
}

export async function createScheduledPayment(input: CreateScheduledPaymentInput) {
  const session = await getServerSession(authOptions);
  if (!session) throw new Error("Unauthorized");
  const userId = getUserIdFromSession(session.user.id);
  validateScheduledPaymentInput(input);

  const category = await prisma.category.findFirst({
    where: { id: input.categoryId, userId, type: "EXPENSE" },
  });
  if (!category) throw new Error("Invalid expense category");

  if (input.accountId) {
    const account = await prisma.account.findFirst({
      where: { id: input.accountId, userId },
    });
    if (!account) throw new Error("Invalid account");
  }

  let investmentId: number | null = input.investmentId ?? null;
  if (investmentId != null) {
    const investment = await prisma.investment.findFirst({
      where: { id: investmentId, userId },
      select: { id: true, accountId: true },
    });
    if (!investment) throw new Error("Invalid investment");
    if (!investment.accountId) {
      throw new Error("Linked investment must have an account for contribution schedules");
    }
  }

  const isRecurring = Boolean(input.isRecurring && input.recurringFrequency);
  const row = await prisma.scheduledPayment.create({
    data: {
      title: input.title.trim(),
      description: input.description?.trim() || null,
      amount: input.amount,
      currency: input.currency,
      scheduledAt: input.scheduledAt,
      categoryId: input.categoryId,
      accountId: input.accountId ?? null,
      userId,
      tags: input.tags ?? [],
      notes: input.notes?.trim() || null,
      isRecurring,
      recurringFrequency: isRecurring ? input.recurringFrequency : null,
      investmentId,
    },
    include: includeRelations,
  });

  revalidatePath("/expenses");
  revalidatePath("/scheduled-payments");
  revalidatePath("/calendar");
  return toScheduledPaymentItem(row as never);
}

export interface UpdateScheduledPaymentInput {
  id: number;
  title: string;
  description?: string;
  amount: number;
  currency: string;
  scheduledAt: Date;
  categoryId: number;
  accountId: number | null;
  tags?: string[];
  notes?: string;
  isRecurring?: boolean;
  recurringFrequency?: RecurringFrequency;
  investmentId?: number | null;
}

export async function updateScheduledPayment(input: UpdateScheduledPaymentInput) {
  const session = await getServerSession(authOptions);
  if (!session) throw new Error("Unauthorized");
  const userId = getUserIdFromSession(session.user.id);
  validateScheduledPaymentInput(input);
  if (!Number.isSafeInteger(input.id) || input.id <= 0) {
    throw new Error("Invalid scheduled payment ID");
  }

  const existing = await prisma.scheduledPayment.findFirst({
    where: { id: input.id, userId },
  });
  if (!existing) throw new Error("Scheduled payment not found");
  if (existing.resolution !== null) {
    throw new Error("Cannot edit a scheduled payment that was already accepted or rejected");
  }

  const category = await prisma.category.findFirst({
    where: { id: input.categoryId, userId, type: "EXPENSE" },
  });
  if (!category) throw new Error("Invalid expense category");

  if (input.accountId) {
    const account = await prisma.account.findFirst({
      where: { id: input.accountId, userId },
    });
    if (!account) throw new Error("Invalid account");
  }

  const investmentId =
    input.investmentId !== undefined ? input.investmentId : existing.investmentId;
  if (investmentId != null) {
    const investment = await prisma.investment.findFirst({
      where: { id: investmentId, userId },
      select: { id: true },
    });
    if (!investment) throw new Error("Invalid investment");
  }

  const isRecurring = Boolean(input.isRecurring && input.recurringFrequency);

  const row = await prisma.scheduledPayment.update({
    where: { id: input.id, userId, resolution: null },
    data: {
      title: input.title.trim(),
      // The scheduling modal does not edit these fields. Omission preserves
      // their saved values; an explicit empty string/array still clears them.
      ...(input.description !== undefined ? { description: input.description.trim() || null } : {}),
      amount: input.amount,
      currency: input.currency,
      scheduledAt: input.scheduledAt,
      categoryId: input.categoryId,
      accountId: input.accountId ?? null,
      ...(input.tags !== undefined ? { tags: input.tags } : {}),
      notes: input.notes?.trim() || null,
      isRecurring,
      recurringFrequency: isRecurring ? input.recurringFrequency : null,
      ...(input.investmentId !== undefined ? { investmentId: input.investmentId } : {}),
    },
    include: includeRelations,
  });

  revalidatePath("/expenses");
  revalidatePath("/scheduled-payments");
  revalidatePath("/calendar");
  return toScheduledPaymentItem(row as never);
}

/** Move scheduled time forward (e.g. from dashboard prompt). Must be strictly in the future. */
export async function postponeScheduledPayment(id: number, newScheduledAt: Date) {
  const session = await getServerSession(authOptions);
  if (!session) throw new Error("Unauthorized");
  const userId = getUserIdFromSession(session.user.id);
  const now = new Date();

  const existing = await prisma.scheduledPayment.findFirst({
    where: { id, userId },
  });
  if (!existing) throw new Error("Scheduled payment not found");
  if (existing.resolution !== null) {
    throw new Error("This scheduled payment was already resolved");
  }

  const at = new Date(newScheduledAt);
  if (Number.isNaN(at.getTime())) throw new Error("Invalid date");
  if (at <= now) {
    throw new Error("New date and time must be in the future");
  }

  await prisma.scheduledPayment.update({
    where: { id, userId, resolution: null },
    data: { scheduledAt: at },
  });

  revalidatePath("/expenses");
  revalidatePath("/scheduled-payments");
  revalidatePath("/dashboard");
  revalidatePath("/calendar");
}

export async function deleteScheduledPayment(id: number, appLockPassword: string) {
  const userId = await requireAppLockPassword(appLockPassword);

  const existing = await prisma.scheduledPayment.findFirst({
    where: { id, userId },
  });
  if (!existing) throw new Error("Scheduled payment not found");
  if (existing.resolution !== null) {
    throw new Error("Cannot delete a scheduled payment that was already accepted or rejected");
  }

  await prisma.scheduledPayment.delete({ where: { id, userId, resolution: null } });
  revalidatePath("/expenses");
  revalidatePath("/scheduled-payments");
  revalidatePath("/calendar");
}

export async function deleteScheduledPayments(
  ids: number[],
  appLockPassword: string
): Promise<{ ok: true; deleted: number } | { error: string }> {
  try {
    const userId = await requireAppLockPassword(appLockPassword);
    const unique = [...new Set(ids)].filter((id) => Number.isFinite(id) && id > 0);
    if (unique.length === 0) return { error: "No payments selected" };

    const result = await prisma.scheduledPayment.deleteMany({
      where: { userId, id: { in: unique }, resolution: null },
    });
    revalidatePath("/expenses");
    revalidatePath("/scheduled-payments");
    revalidatePath("/calendar");
    return { ok: true, deleted: result.count };
  } catch (e) {
    console.error(e);
    return { error: e instanceof Error ? e.message : "Failed to delete scheduled payments" };
  }
}

export async function acceptScheduledPayment(
  id: number,
  options?: { allowEarly?: boolean }
) {
  const session = await getServerSession(authOptions);
  if (!session) throw new Error("Unauthorized");
  const userId = getUserIdFromSession(session.user.id);
  const allowEarly = options?.allowEarly === true;

  try {
  const expense = await prisma.$transaction(async (tx) => {
    const where = { id, userId };
    let sp = await tx.scheduledPayment.findFirst({ where, include: { category: true } });
    const contributionCurrency = sp?.investmentId != null
      ? await getLockedLedgerCurrency(tx, userId)
      : null;
    if (contributionCurrency) {
      sp = await tx.scheduledPayment.findFirst({ where, include: { category: true } });
    }
    if (!sp) throw new Error("Scheduled payment not found");
    if (sp.investmentId == null && sp.tags?.includes("investment-contribution")) {
      throw new Error("This contribution no longer has a linked investment. Delete the reminder to clear it.");
    }
    if (sp.resolution !== null) throw new Error("This scheduled payment was already resolved");
    // Early accept keeps scheduledAt unchanged; only skips the due-date gate.
    if (!allowEarly && sp.scheduledAt > new Date()) {
      throw new Error("This payment is not due yet");
    }

    // The conditional write locks this occurrence. Concurrent accept/reject requests
    // cannot claim it again; all changes roll back if any following step fails.
    const claimed = await tx.scheduledPayment.updateMany({
      where: { id, userId, resolution: null },
      data: { resolution: ScheduledPaymentResolution.ACCEPTED, resolvedAt: new Date() },
    });
    if (claimed.count !== 1) throw new Error("This scheduled payment was already resolved");

    const user = await tx.user.findUnique({ where: { id: userId }, select: { currency: true } });
    const isInvestmentContribution = sp.investmentId != null;
    const expensePayload: Omit<Expense, "id" | "createdAt" | "updatedAt"> = {
      title: sp.title,
      description: sp.description ?? undefined,
      amount: parseFloat(String(sp.amount)),
      currency: sp.currency,
      date: sp.scheduledAt,
      categoryId: sp.categoryId,
      category: sp.category as Category,
      accountId: sp.accountId ?? null,
      account: null,
      userId,
      tags: sp.tags || [],
      location: [],
      notes: sp.notes ?? undefined,
      isRecurring: false,
      recurringFrequency: undefined,
      transactionLocation: null,
      transactionLocationId: null,
    };
    const created = await createExpenseInTransaction(tx, expensePayload, userId, user, {
      affectAccountBalance: !isInvestmentContribution,
    });
    await tx.scheduledPayment.update({ where: { id }, data: { createdExpenseId: created.id } });

    let targetIdForRecalc: number | null = null;
    if (sp.investmentId != null && contributionCurrency) {
      const contributionInLedger = await convertForDisplayWithDbRates(
        parseFloat(String(sp.amount)),
        sp.currency,
        contributionCurrency,
        userId
      );
      await applyContributionToInvestmentInTransaction(
        tx,
        userId,
        sp.investmentId,
        contributionInLedger
      );
      const inv = await tx.investment.findFirst({
        where: { id: sp.investmentId, userId },
        select: { investmentTargetId: true },
      });
      targetIdForRecalc = inv?.investmentTargetId ?? null;
    }

    await createNextRecurringOccurrence(sp, tx);
    return {
      id: created.id,
      title: sp.title,
      amount: Number(sp.amount),
      isInvestmentContribution,
      targetIdForRecalc,
    };
  });

  // These optional side effects run only after the financial transaction commits.
  try {
    await autoBookmarkHighValueTransaction(expense.id, "EXPENSE", expense.title, expense.amount);
  } catch (error) {
    console.error("Failed to auto-bookmark scheduled expense:", error);
  }
  try {
    const { generateNotificationsForUser } = await import("../../../actions/notifications");
    await generateNotificationsForUser(userId);
  } catch (error) {
    console.error("Failed to check notifications after scheduled expense:", error);
  }

  if (expense.targetIdForRecalc) {
    try {
      const { recalcOpenContributionSchedulesForTarget } = await import(
        "../../investments/actions/schedule-investment"
      );
      await recalcOpenContributionSchedulesForTarget(userId, expense.targetIdForRecalc);
    } catch (error) {
      // Accept already committed; don't surface recalc failure as an accept failure.
      console.error("Failed to recalc contribution schedule after accept:", error);
    }
  }

  revalidatePath("/expenses");
  revalidatePath("/accounts");
  revalidatePath("/dashboard");
  revalidatePath("/scheduled-payments");
  revalidatePath("/calendar");
  if (expense.isInvestmentContribution) {
    revalidatePath("/investments");
  }
  } catch (error) {
    console.error("Failed to accept scheduled payment:", error);
    // Plain Error so production clients get the real message (e.g. insufficient free balance).
    throw new Error(
      financialWriteErrorMessage(
        error,
        error instanceof Error ? error.message : "Could not accept scheduled payment"
      )
    );
  }
}

export async function rejectScheduledPayment(id: number) {
  const session = await getServerSession(authOptions);
  if (!session) throw new Error("Unauthorized");
  const userId = getUserIdFromSession(session.user.id);

  let targetIdForRecalc: number | null = null;
  await prisma.$transaction(async (tx) => {
    const where = { id, userId };
    let sp = await tx.scheduledPayment.findFirst({ where });
    if (sp?.investmentId != null) {
      await getLockedLedgerCurrency(tx, userId);
      sp = await tx.scheduledPayment.findFirst({ where });
    }
    if (!sp) throw new Error("Scheduled payment not found");
    if (sp.resolution !== null) throw new Error("This scheduled payment was already resolved");
    if (sp.scheduledAt > new Date()) throw new Error("This payment is not due yet");

    const claimed = await tx.scheduledPayment.updateMany({
      where: { id, userId, resolution: null },
      data: { resolution: ScheduledPaymentResolution.REJECTED, resolvedAt: new Date() },
    });
    if (claimed.count !== 1) throw new Error("This scheduled payment was already resolved");
    await createNextRecurringOccurrence(sp, tx);

    if (sp.investmentId != null) {
      const inv = await tx.investment.findFirst({
        where: { id: sp.investmentId, userId },
        select: { investmentTargetId: true },
      });
      targetIdForRecalc = inv?.investmentTargetId ?? null;
    }
  });

  if (targetIdForRecalc) {
    try {
      const { recalcOpenContributionSchedulesForTarget } = await import(
        "../../investments/actions/schedule-investment"
      );
      await recalcOpenContributionSchedulesForTarget(userId, targetIdForRecalc);
    } catch (error) {
      console.error("Failed to recalc contribution schedule after reject:", error);
    }
  }

  revalidatePath("/expenses");
  revalidatePath("/dashboard");
  revalidatePath("/scheduled-payments");
  revalidatePath("/calendar");
  if (targetIdForRecalc) revalidatePath("/investments");
}
