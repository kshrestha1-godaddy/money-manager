"use server";

import prisma from "@repo/db/client";
import { requireAppLockPassword } from "../lib/security/require-app-lock-password";
import type { TransactionType } from "../utils/formUtils";
import { getTodayInTimezone, isValidTimezone } from "../utils/timezone";
import { getAuthenticatedSession, getUserIdFromSession } from "../utils/auth";

function validateType(type: TransactionType) {
    if (type !== "INCOME" && type !== "EXPENSE") {
        throw new Error("Invalid transaction type");
    }
}

async function getOwnerId() {
    const session = await getAuthenticatedSession();
    return getUserIdFromSession(session.user.id);
}

function currentMonthInTimezone(timezone: string) {
    const zone = timezone.trim();
    return getTodayInTimezone(isValidTimezone(zone) ? zone : "UTC").dateString.slice(0, 7);
}

export async function getFinancialMonthLocks(type: TransactionType) {
    validateType(type);
    const userId = await getOwnerId();
    const [state] = await prisma.$queryRaw<Array<{
        timezone: string;
        overrides: Record<string, boolean>;
    }>>`
        SELECT (SELECT "timezone" FROM "User" WHERE id = ${userId}) AS timezone,
            COALESCE(jsonb_object_agg("month", "locked"), '{}'::jsonb) AS overrides
        FROM "FinancialMonthLock"
        WHERE "userId" = ${userId} AND "transactionType" = ${type}
    `;
    if (!state?.timezone) throw new Error("User not found");
    return { currentMonth: currentMonthInTimezone(state.timezone), overrides: state.overrides };
}

export async function setFinancialMonthLock(
    type: TransactionType,
    month: string,
    locked: boolean,
    password?: string,
) {
    validateType(type);
    if (typeof month !== "string" || !/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month) || typeof locked !== "boolean") {
        return { error: "Invalid month lock request" };
    }

    try {
        const userId = locked ? await getOwnerId() : await requireAppLockPassword(password ?? "");

        await prisma.$transaction(async (tx) => {
            // Take the FK's user lock before the advisory lock, in ledger write order.
            await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR KEY SHARE`;
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(1935048801, ${userId}::integer)`;

            const user = await tx.user.findUniqueOrThrow({
                where: { id: userId },
                select: { timezone: true },
            });

            if (!locked && month === currentMonthInTimezone(user.timezone)) {
                // Clearing the override lets the default lock take effect at rollover.
                await tx.$executeRaw`
                    DELETE FROM "FinancialMonthLock"
                    WHERE "userId" = ${userId} AND "transactionType" = ${type} AND "month" = ${month}
                `;
            } else {
                await tx.$executeRaw`
                    INSERT INTO "FinancialMonthLock" ("userId", "transactionType", "month", "locked")
                    VALUES (${userId}, ${type}, ${month}, ${locked})
                    ON CONFLICT ("userId", "transactionType", "month")
                    DO UPDATE SET "locked" = EXCLUDED."locked"
                `;
            }
        });

        return { state: await getFinancialMonthLocks(type) };
    } catch (error) {
        if (error instanceof Error && error.name === "AppLockPasswordError") {
            return { error: error.message };
        }
        console.error("Failed to update financial month lock", error);
        return { error: "Could not update the month lock. Please try again." };
    }
}
