"use server";

import prisma from "@repo/db/client";
import { getInvestmentTypeLabel } from "../../investments/utils/investmentTypeUi";
import {
    ActivityAction,
    ActivityCategory,
    ActivityEntityType,
} from "@prisma/client";
import { AccountInterface } from "../../../types/accounts";
import { 
    getUserIdFromSession, 
    getAuthenticatedSession, 
    createErrorResponse,
    decimalToNumber 
} from "../../../utils/auth";
import {
    ACCOUNT_BALANCE_ACTIVITY_SOURCES,
    logAccountBalanceFromTransaction,
} from "../../../utils/accountActivityLog";
import { requireAppLockPassword } from "../../../lib/security/require-app-lock-password";
import { convertForDisplayWithDbRates } from "../../../utils/currencyDisplayServer";
import { normalizeSupportedCurrency } from "../../../utils/currency";
import { getLockedLedgerCurrency } from "../../../utils/ledgerCurrency";

export interface IncomeExpenseAccountActivityRow {
    id: number;
    createdAt: string;
    action: string;
    entityType: string;
    entityId: number | null;
    description: string;
    category: string;
    metadata: Record<string, unknown> | null;
}

export async function getAllAccounts(): Promise<AccountInterface[]> {
    try {
        const accounts = await prisma.account.findMany();
        
        // Convert Decimal balance to number to prevent serialization issues
        return accounts.map(account => ({
            ...account,
            balance: decimalToNumber(account.balance ?? 0, 'balance'),
            accountOpeningDate: new Date(account.accountOpeningDate),
            createdAt: new Date(account.createdAt),
            updatedAt: new Date(account.updatedAt),
            // Convert null values to undefined for compatibility with AccountInterface
            appUsername: account.appUsername || undefined,
            appPassword: account.appPassword || undefined,
            appPin: account.appPin || undefined,
            notes: account.notes || undefined,
            nickname: account.nickname || undefined,
        }));
    } catch (error) {
        console.error("Failed to fetch all accounts:", error);
        throw error;
    }
}

export async function getUserAccounts() {
    try {
        const session = await getAuthenticatedSession();
        const userId = getUserIdFromSession(session.user.id);
        
        const user = await prisma.user.findUnique({
            where: {
                id: userId,
            },
        });

        if (!user) {
            // If user doesn't exist, create them (for OAuth users)
            if (session.user.email && session.user.name) {
                console.info(`Creating new OAuth user: ${session.user.email}`);
                const newUser = await prisma.user.create({
                    data: {
                        id: userId,
                        email: session.user.email,
                        name: session.user.name,
                        number: `oauth_${userId}`, // Temporary number for OAuth users
                        password: "oauth_user", // Placeholder password for OAuth users
                    },
                });
                
                // Return empty accounts array for new user
                return [];
            } else {
                console.error(`User not found and insufficient OAuth data for user ID: ${userId}`);
                return createErrorResponse("User not found in database and insufficient data to create user");
            }
        }

        const accounts = await prisma.account.findMany({
            where: {
                userId: user.id,
            },
        });
        
        // Convert Decimal balance to number to prevent serialization issues
        const formattedAccounts = accounts.map(account => ({
            ...account,
            balance: decimalToNumber(account.balance ?? 0, 'balance'),
            accountOpeningDate: new Date(account.accountOpeningDate),
            createdAt: new Date(account.createdAt),
            updatedAt: new Date(account.updatedAt),
            // Convert null values to undefined for compatibility with AccountInterface
            appUsername: account.appUsername || undefined,
            appPassword: account.appPassword || undefined,
            appPin: account.appPin || undefined,
            notes: account.notes || undefined,
            nickname: account.nickname || undefined,
        })) as AccountInterface[];

        return formattedAccounts;
    } catch (error) {
        console.error("Failed to fetch user accounts:", error);
        return createErrorResponse("Failed to load accounts. Please try again.");
    }
}

export async function createAccount(account: Omit<AccountInterface, 'id' | 'userId' | 'createdAt' | 'updatedAt'>) {
    try {
        const session = await getAuthenticatedSession();
        const userId = getUserIdFromSession(session.user.id);
        
        const user = await prisma.user.findUnique({
            where: {
                id: userId,
            },
        });

        if (!user) {
            console.error(`User not found when creating account for user ID: ${userId}`);
            throw new Error("User not found");
        }

        // Use transaction to handle account creation and uniqueness validation atomically
        const result = await prisma.$transaction(async (tx) => {
            // Balance from the client must already be in locked ledger currency.
            const userCurrency = await getLockedLedgerCurrency(tx, userId);
            const openingBalance = Number(account.balance ?? 0);
            if (!Number.isFinite(openingBalance)) {
                throw new Error("Opening balance must be a finite number in ledger currency.");
            }

            // Check for account number uniqueness inside transaction
            if (account.accountNumber) {
                const existingAccount = await tx.account.findUnique({
                    where: {
                        accountNumber: account.accountNumber,
                    },
                });

                if (existingAccount) {
                    throw new Error(`Account number ${account.accountNumber} is already in use. Please use a different account number.`);
                }
            }

            // Create the account
            const newAccount = await tx.account.create({
                data: {
                    ...account,
                    userId: user.id,
                    balance: openingBalance,
                },
            });

            if (openingBalance !== 0) {
                await logAccountBalanceFromTransaction(tx, {
                    userId,
                    action: ActivityAction.CREATE,
                    entityType: ActivityEntityType.ACCOUNT,
                    entityId: newAccount.id,
                    category: ActivityCategory.TRANSACTION,
                    accountId: newAccount.id,
                    accountBankName: newAccount.bankName,
                    holderName: newAccount.holderName,
                    balanceDeltaUserCurrency: openingBalance,
                    userCurrency,
                    transactionTitle: `Opening balance · ${newAccount.bankName}`,
                    transactionAmountOriginal: openingBalance,
                    transactionCurrency: userCurrency,
                    reason: "opening_balance",
                });
            }

            return newAccount;
        });
        
        console.info(`Account created successfully for user ${userId}: ${result.bankName} (${result.accountNumber})`);
        
        // Convert Decimal balance to number to prevent serialization issues
        return {
            ...result,
            balance: decimalToNumber(result.balance ?? 0, 'balance'),
            accountOpeningDate: new Date(result.accountOpeningDate),
            createdAt: new Date(result.createdAt),
            updatedAt: new Date(result.updatedAt),
            // Convert null values to undefined for compatibility with AccountInterface
            appUsername: result.appUsername || undefined,
            appPassword: result.appPassword || undefined,
            appPin: result.appPin || undefined,
            notes: result.notes || undefined,
            nickname: result.nickname || undefined,
        } as AccountInterface;
    } catch (error: any) {
        console.error(`Failed to create account for user: ${error.message}`, { account: account.bankName });
        // Handle Prisma unique constraint errors
        if (error.code === 'P2002' && error.meta?.target?.includes('accountNumber')) {
            throw new Error(`Account number ${account.accountNumber} is already in use. Please use a different account number.`);
        }
        // Re-throw other errors
        throw error;
    }
}

export async function updateAccount(id: number, account: Partial<Omit<AccountInterface, 'id' | 'userId' | 'createdAt' | 'updatedAt'>>) {
    try {
        const session = await getAuthenticatedSession();
        const userId = getUserIdFromSession(session.user.id);

        // Use transaction to handle account update and uniqueness validation atomically
        const result = await prisma.$transaction(async (tx) => {
            const userCurrency = await getLockedLedgerCurrency(tx, userId);

            // Verify the account belongs to the user
            const existingAccount = await tx.account.findFirst({
                where: {
                    id,
                    userId: userId,
                },
            });

            if (!existingAccount) {
                throw new Error("Account not found or unauthorized");
            }

            // Check for account number uniqueness if it's being updated
            if (account.accountNumber && account.accountNumber !== existingAccount.accountNumber) {
                const duplicateAccount = await tx.account.findUnique({
                    where: {
                        accountNumber: account.accountNumber,
                    },
                });

                if (duplicateAccount && duplicateAccount.id !== id) {
                    throw new Error(`Account number ${account.accountNumber} is already in use. Please use a different account number.`);
                }
            }

            const nextData = { ...account };
            if (nextData.balance !== undefined) {
                const nextBalance = Number(nextData.balance);
                if (!Number.isFinite(nextBalance)) {
                    throw new Error("Balance must be a finite number in ledger currency.");
                }
                nextData.balance = nextBalance;
            }

            // Update the account
            const updatedAccount = await tx.account.update({
                where: { id },
                data: nextData,
            });

            if (nextData.balance !== undefined) {
                const previousBalance = decimalToNumber(existingAccount.balance ?? 0, "balance");
                const delta = nextData.balance - previousBalance;
                if (delta !== 0) {
                    await logAccountBalanceFromTransaction(tx, {
                        userId,
                        action: ActivityAction.UPDATE,
                        entityType: ActivityEntityType.ACCOUNT,
                        entityId: updatedAccount.id,
                        category: ActivityCategory.TRANSACTION,
                        accountId: updatedAccount.id,
                        accountBankName: updatedAccount.bankName,
                        holderName: updatedAccount.holderName,
                        balanceDeltaUserCurrency: delta,
                        userCurrency,
                        transactionTitle: `Manual balance update · ${updatedAccount.bankName}`,
                        transactionAmountOriginal: Math.abs(delta),
                        transactionCurrency: userCurrency,
                        reason: "manual_balance_adjust",
                    });
                }
            }

            return updatedAccount;
        });
        
        console.info(`Account updated successfully: ${id} for user ${userId}`);
        
        // Convert Decimal balance to number to prevent serialization issues
        return {
            ...result,
            balance: decimalToNumber(result.balance ?? 0, 'balance'),
            accountOpeningDate: new Date(result.accountOpeningDate),
            createdAt: new Date(result.createdAt),
            updatedAt: new Date(result.updatedAt),
            // Convert null values to undefined for compatibility with AccountInterface
            appUsername: result.appUsername || undefined,
            appPassword: result.appPassword || undefined,
            appPin: result.appPin || undefined,
            notes: result.notes || undefined,
            nickname: result.nickname || undefined,
        } as AccountInterface;
    } catch (error: any) {
        console.error(`Failed to update account ${id}: ${error.message}`);
        // Handle Prisma unique constraint errors
        if (error.code === 'P2002' && error.meta?.target?.includes('accountNumber')) {
            throw new Error(`Account number ${account.accountNumber} is already in use. Please use a different account number.`);
        }
        // Re-throw other errors
        throw error;
    }
}

export async function bulkUpdateAccountBalances(updates: { id: number; balance: number }[]) {
    try {
        const session = await getAuthenticatedSession();
        const userId = getUserIdFromSession(session.user.id);

        if (updates.length === 0) {
            const accounts = await prisma.account.findMany({ where: { userId } });
            return accounts.map((account) => ({
                ...account,
                balance: decimalToNumber(account.balance ?? 0, "balance"),
                accountOpeningDate: new Date(account.accountOpeningDate),
                createdAt: new Date(account.createdAt),
                updatedAt: new Date(account.updatedAt),
                appUsername: account.appUsername || undefined,
                appPassword: account.appPassword || undefined,
                appPin: account.appPin || undefined,
                notes: account.notes || undefined,
                nickname: account.nickname || undefined,
            })) as AccountInterface[];
        }

        const ids = [...new Set(updates.map((u) => u.id))];
        const owned = await prisma.account.findMany({
            where: { userId, id: { in: ids } },
            select: { id: true, balance: true, bankName: true, holderName: true },
        });

        if (owned.length !== ids.length) {
            throw new Error("One or more accounts were not found or are not yours");
        }

        const ownedById = new Map(owned.map((account) => [account.id, account]));

        await prisma.$transaction(async (tx) => {
            const userCurrency = await getLockedLedgerCurrency(tx, userId);

            for (const update of updates) {
                const nextBalance = Number(update.balance);
                if (!Number.isFinite(nextBalance)) {
                    throw new Error("Balance must be a finite number in ledger currency.");
                }

                const existing = ownedById.get(update.id);
                if (!existing) {
                    throw new Error("One or more accounts were not found or are not yours");
                }

                const previousBalance = decimalToNumber(existing.balance ?? 0, "balance");
                const delta = nextBalance - previousBalance;

                await tx.account.update({
                    where: { id: update.id },
                    data: { balance: nextBalance },
                });

                if (delta !== 0) {
                    await logAccountBalanceFromTransaction(tx, {
                        userId,
                        action: ActivityAction.UPDATE,
                        entityType: ActivityEntityType.ACCOUNT,
                        entityId: update.id,
                        category: ActivityCategory.BULK_OPERATION,
                        accountId: update.id,
                        accountBankName: existing.bankName,
                        holderName: existing.holderName,
                        balanceDeltaUserCurrency: delta,
                        userCurrency,
                        transactionTitle: `Bulk balance adjust · ${existing.bankName}`,
                        transactionAmountOriginal: Math.abs(delta),
                        transactionCurrency: userCurrency,
                        reason: "bulk_balance_adjust",
                    });
                }
            }
        });

        const refreshed = await prisma.account.findMany({ where: { userId } });

        return refreshed.map((account) => ({
            ...account,
            balance: decimalToNumber(account.balance ?? 0, "balance"),
            accountOpeningDate: new Date(account.accountOpeningDate),
            createdAt: new Date(account.createdAt),
            updatedAt: new Date(account.updatedAt),
            appUsername: account.appUsername || undefined,
            appPassword: account.appPassword || undefined,
            appPin: account.appPin || undefined,
            notes: account.notes || undefined,
            nickname: account.nickname || undefined,
        })) as AccountInterface[];
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : "Failed to update balances";
        console.error("bulkUpdateAccountBalances:", error);
        throw new Error(message);
    }
}

export async function deleteAccount(id: number, appLockPassword: string) {
    try {
        const userId = await requireAppLockPassword(appLockPassword);

        // Verify the account belongs to the user
        const existingAccount = await prisma.account.findFirst({
            where: {
                id,
                userId: userId,
            },
        });

        if (!existingAccount) {
            console.error(`Account deletion failed - not found or unauthorized: ${id} for user ${userId}`);
            throw new Error("Account not found or unauthorized");
        }

        await prisma.account.delete({
            where: { id },
        });

        console.info(`Account deleted successfully: ${id} for user ${userId}`);
        return { success: true };
    } catch (error) {
        console.error(`Failed to delete account ${id}:`, error);
        throw error;
    }
}

export async function bulkDeleteAccounts(accountIds: number[], appLockPassword: string) {
    try {
        const userId = await requireAppLockPassword(appLockPassword);

        // Verify all accounts belong to the user
        const userAccounts = await prisma.account.findMany({
            where: {
                id: { in: accountIds },
                userId: userId,
            },
        });

        if (userAccounts.length !== accountIds.length) {
            console.error(`Bulk delete failed - some accounts not found or unauthorized for user ${userId}`);
            throw new Error("Some accounts not found or unauthorized");
        }

        await prisma.account.deleteMany({
            where: {
                id: { in: accountIds },
                userId: userId,
            },
        });

        console.info(`Bulk account deletion successful: ${accountIds.length} accounts for user ${userId}`);
        return { success: true, deletedCount: accountIds.length };
    } catch (error) {
        console.error(`Failed to bulk delete accounts:`, error);
        throw error;
    }
}

export async function bulkCreateAccounts(accounts: Omit<AccountInterface, 'id' | 'userId' | 'createdAt' | 'updatedAt'>[]) {
    try {
        const session = await getAuthenticatedSession();
        const userId = getUserIdFromSession(session.user.id);
        
        // Use transaction to handle bulk account creation with uniqueness validation
        const result = await prisma.$transaction(async (tx) => {
            const lockedLedgerCurrency = await getLockedLedgerCurrency(tx, userId);
            const createdAccounts: any[] = [];
            const errors: string[] = [];
            let successCount = 0;

            for (let i = 0; i < accounts.length; i++) {
                const account = accounts[i];
                if (!account) {
                    errors.push(`Account ${i + 1}: Invalid account data`);
                    continue;
                }

                try {
                    const importedAccount = account as typeof account & {
                        balanceCurrency?: string;
                    };
                    const accountCurrency = normalizeSupportedCurrency(lockedLedgerCurrency);
                    const balance = importedAccount.balance || 0;
                    const balanceInAccountCurrency = importedAccount.balanceCurrency
                        ? await convertForDisplayWithDbRates(
                            balance,
                            importedAccount.balanceCurrency,
                            accountCurrency,
                            userId
                        )
                        : balance;

                    // Check for account number uniqueness inside transaction
                    if (account.accountNumber) {
                        const existingAccount = await tx.account.findUnique({
                            where: {
                                accountNumber: account.accountNumber,
                            },
                        });

                        if (existingAccount) {
                            errors.push(`Account ${i + 1}: Account number ${account.accountNumber} is already in use`);
                            continue;
                        }
                    }

                    // Ensure required fields are present
                    if (!account.holderName || !account.bankName) {
                        errors.push(`Account ${i + 1}: Missing required fields (holder name or bank name)`);
                        continue;
                    }

                    // Create the account
                    const newAccount = await tx.account.create({
                        data: {
                            holderName: account.holderName,
                            accountNumber: account.accountNumber || '',
                            branchCode: account.branchCode || '',
                            bankName: account.bankName,
                            branchName: account.branchName || '',
                            bankAddress: account.bankAddress || '',
                            accountType: account.accountType || '',
                            mobileNumbers: account.mobileNumbers || [],
                            branchContacts: account.branchContacts || [],
                            swift: account.swift || '',
                            bankEmail: account.bankEmail || '',
                            accountOpeningDate: account.accountOpeningDate,
                            securityQuestion: account.securityQuestion || [],
                            balance: balanceInAccountCurrency,
                            appUsername: account.appUsername || null,
                            appPassword: null, // Not imported for security
                            appPin: null, // Not imported for security
                            notes: account.notes || null,
                            nickname: account.nickname || null,
                            userId: user.id,
                        },
                    });

                    createdAccounts.push({
                        ...newAccount,
                        balance: decimalToNumber(newAccount.balance ?? 0, 'balance'),
                        accountOpeningDate: new Date(newAccount.accountOpeningDate),
                        createdAt: new Date(newAccount.createdAt),
                        updatedAt: new Date(newAccount.updatedAt),
                        // Convert null values to undefined for compatibility with AccountInterface
                        appUsername: newAccount.appUsername || undefined,
                        appPassword: newAccount.appPassword || undefined,
                        appPin: newAccount.appPin || undefined,
                        notes: newAccount.notes || undefined,
                        nickname: newAccount.nickname || undefined,
                    });
                    successCount++;
                } catch (error: any) {
                    console.error(`Failed to create account ${i + 1}:`, error);
                    // Handle Prisma unique constraint errors
                    if (error.code === 'P2002' && error.meta?.target?.includes('accountNumber')) {
                        errors.push(`Account ${i + 1}: Account number ${account?.accountNumber || 'unknown'} is already in use`);
                    } else {
                        errors.push(`Account ${i + 1}: ${error.message}`);
                    }
                }
            }

            return { createdAccounts, errors, successCount };
        });
        
        console.info(`Bulk account creation completed for user ${userId}: ${result.successCount} successful, ${result.errors.length} errors`);
        
        return {
            success: result.successCount > 0,
            data: result.createdAccounts as AccountInterface[],
            errors: result.errors,
            successCount: result.successCount,
            totalAttempted: accounts.length
        };
    } catch (error: any) {
        console.error(`Failed to bulk create accounts for user: ${error.message}`);
        throw error;
    }
}

/** Purchase amounts of withheld positions, grouped by their linked account. */
export async function getWithheldInvestmentDetailsByAccount(): Promise<Record<string, { id: number; name: string; targetName: string | null; amount: number }[]>> {
    const session = await getAuthenticatedSession();
    const userId = getUserIdFromSession(session.user.id);
    const investments = await prisma.investment.findMany({
        where: { userId, deductFromAccount: true, accountId: { not: null } },
        select: {
            id: true, name: true, accountId: true, quantity: true, purchasePrice: true,
            investmentTarget: { select: { nickname: true, investmentType: true } },
        },
        orderBy: [{ name: "asc" }, { id: "asc" }],
    });
    const details: Record<string, { id: number; name: string; targetName: string | null; amount: number }[]> = {};
    for (const investment of investments) {
        if (investment.accountId === null) continue;
        (details[investment.accountId] ??= []).push({
            id: investment.id,
            name: investment.name,
            targetName: investment.investmentTarget
                ? investment.investmentTarget.nickname?.trim() || getInvestmentTypeLabel(investment.investmentTarget.investmentType)
                : null,
            amount: Number(investment.quantity) * Number(investment.purchasePrice),
        });
    }
    return details;
}

/**
 * Get withheld amounts from investments grouped by bank name
 * Only includes investments where deductFromAccount is true (user has chosen to mark as withheld)
 */
export async function getWithheldAmountsByBank(): Promise<Record<string, number>> {
    try {
        const session = await getAuthenticatedSession();
        const userId = getUserIdFromSession(session.user.id);

        // Fetch investments that are specifically marked as withheld from accounts
        // Only include investments where deductFromAccount is true
        const withheldInvestments = await prisma.investment.findMany({
            where: {
                userId: userId,
                deductFromAccount: true, // Only include investments marked as withheld
                accountId: {
                    not: null // Only include investments linked to accounts
                }
            },
            include: {
                account: {
                    select: {
                        bankName: true
                    }
                }
            }
        });

        // Group withheld amounts by bank name
        const withheldByBank: Record<string, number> = {};
        
        withheldInvestments.forEach(investment => {
            if (investment.account) {
                const bankName = investment.account.bankName;
                
                // Calculate investment amount using simplified formula: quantity × purchasePrice
                const amount = parseFloat(investment.quantity.toString()) * parseFloat(investment.purchasePrice.toString());
                
                if (withheldByBank[bankName]) {
                    withheldByBank[bankName] += amount;
                } else {
                    withheldByBank[bankName] = amount;
                }
            }
        });

        return withheldByBank;
    } catch (error) {
        console.error("Failed to fetch withheld amounts by bank:", error);
        return {};
    }
}

export async function transferMoney(
    fromAccountId: number,
    toAccountId: number,
    amount: number,
    notes?: string,
    entry?: { entryAmount: number; entryCurrency: string }
) {
    try {
        const session = await getAuthenticatedSession();
        const userId = getUserIdFromSession(session.user.id);

        // Validate input
        if (fromAccountId === toAccountId) {
            throw new Error("Source and destination accounts cannot be the same");
        }

        if (amount <= 0) {
            throw new Error("Transfer amount must be greater than 0");
        }

        // Find existing Self Transfer of Money category
        let transferCategory = await prisma.category.findFirst({
            where: {
                userId: userId,
                OR: [
                    { name: "Transfer" },
                    { name: "Self Transfer of Money" },
                    { name: "SToM (Self Transfer of Money)" }
                ],
                type: "EXPENSE"
            }
        });

        if (!transferCategory) {
            // Create the category if it doesn't exist
            transferCategory = await prisma.category.create({
                data: {
                    name: "SToM (Self Transfer of Money)",
                    type: "EXPENSE",
                    color: "#8B5CF6", // Purple color for transfers
                    icon: "↔️",
                    includedInBudget: false, // Transfers shouldn't be included in budget calculations
                    userId: userId
                }
            });
        }

        // Use transaction to ensure all operations succeed or fail together
        const result = await prisma.$transaction(async (tx) => {
            const userCurrency = await getLockedLedgerCurrency(tx, userId);
            const entryCurrency = normalizeSupportedCurrency(
                entry?.entryCurrency,
                userCurrency
            );
            const entryAmount =
                entry?.entryAmount != null && Number.isFinite(entry.entryAmount)
                    ? entry.entryAmount
                    : amount;

            // Verify both accounts belong to the user
            const fromAccount = await tx.account.findFirst({
                where: {
                    id: fromAccountId,
                    userId: userId,
                },
            });

            const toAccount = await tx.account.findFirst({
                where: {
                    id: toAccountId,
                    userId: userId,
                },
            });

            if (!fromAccount) {
                throw new Error("Source account not found or unauthorized");
            }

            if (!toAccount) {
                throw new Error("Destination account not found or unauthorized");
            }

            // Check if source account has sufficient balance
            const sourceBalance = decimalToNumber(fromAccount.balance ?? 0, 'balance');
            if (sourceBalance < amount) {
                throw new Error(`Insufficient balance. Available: ${sourceBalance} ${userCurrency}`);
            }

            // Update account balances
            const updatedFromAccount = await tx.account.update({
                where: { id: fromAccountId },
                data: { 
                    balance: {
                        decrement: amount
                    }
                },
            });

            const updatedToAccount = await tx.account.update({
                where: { id: toAccountId },
                data: { 
                    balance: {
                        increment: amount
                    }
                },
            });

            // Tracking row only: amount + snapshots stay 0 so expense totals ignore
            // this row. The real ledger move is on Account.balance; transfer size is
            // recorded in notes and the activity log (not in accountAmount).
            const transferExpense = await tx.expense.create({
                data: {
                    title: `Transfer: ${fromAccount.bankName} → ${toAccount.bankName}`,
                    description: `Money transfer between accounts`,
                    amount: 0,
                    currency: userCurrency,
                    accountAmount: 0,
                    accountCurrency: userCurrency,
                    appliedExchangeRate: 0,
                    date: new Date(),
                    category: {
                        connect: { id: transferCategory!.id }
                    },
                    account: {
                        connect: { id: fromAccountId }
                    },
                    user: {
                        connect: { id: userId }
                    },
                    tags: ["Transfer", "Self-Transfer"],
                    location: [],
                    notes: `Transfer Amount: ${entryAmount} ${entryCurrency} (${amount} ${userCurrency} ledger) | From: ${fromAccount.bankName} (${fromAccount.accountNumber}) | To: ${toAccount.bankName} (${toAccount.accountNumber})${notes ? ` | Notes: ${notes}` : ''}`,
                    isRecurring: false
                }
            });

            const transferTitle = `Transfer: ${fromAccount.bankName} → ${toAccount.bankName}`;

            await logAccountBalanceFromTransaction(tx, {
                userId,
                action: ActivityAction.CREATE,
                entityType: ActivityEntityType.ACCOUNT,
                entityId: transferExpense.id,
                category: ActivityCategory.TRANSACTION,
                accountId: fromAccountId,
                accountBankName: fromAccount.bankName,
                holderName: fromAccount.holderName,
                balanceDeltaUserCurrency: -amount,
                userCurrency,
                transactionTitle: `${transferTitle} (sent)`,
                transactionAmountOriginal: entryAmount,
                transactionCurrency: entryCurrency,
                reason: "self_transfer_out",
                extraMetadata: {
                    transferLeg: "out",
                    peerAccountId: toAccountId,
                    peerBankName: toAccount.bankName,
                },
            });

            await logAccountBalanceFromTransaction(tx, {
                userId,
                action: ActivityAction.CREATE,
                entityType: ActivityEntityType.ACCOUNT,
                entityId: transferExpense.id,
                category: ActivityCategory.TRANSACTION,
                accountId: toAccountId,
                accountBankName: toAccount.bankName,
                holderName: toAccount.holderName,
                balanceDeltaUserCurrency: amount,
                userCurrency,
                transactionTitle: `${transferTitle} (received)`,
                transactionAmountOriginal: entryAmount,
                transactionCurrency: entryCurrency,
                reason: "self_transfer_in",
                extraMetadata: {
                    transferLeg: "received",
                    peerAccountId: fromAccountId,
                    peerBankName: fromAccount.bankName,
                },
            });

            return {
                fromAccount: {
                    ...updatedFromAccount,
                    balance: decimalToNumber(updatedFromAccount.balance ?? 0, 'balance'),
                    accountOpeningDate: new Date(updatedFromAccount.accountOpeningDate),
                    createdAt: new Date(updatedFromAccount.createdAt),
                    updatedAt: new Date(updatedFromAccount.updatedAt),
                    appUsername: updatedFromAccount.appUsername || undefined,
                    appPassword: updatedFromAccount.appPassword || undefined,
                    appPin: updatedFromAccount.appPin || undefined,
                    notes: updatedFromAccount.notes || undefined,
                    nickname: updatedFromAccount.nickname || undefined,
                },
                toAccount: {
                    ...updatedToAccount,
                    balance: decimalToNumber(updatedToAccount.balance ?? 0, 'balance'),
                    accountOpeningDate: new Date(updatedToAccount.accountOpeningDate),
                    createdAt: new Date(updatedToAccount.createdAt),
                    updatedAt: new Date(updatedToAccount.updatedAt),
                    appUsername: updatedToAccount.appUsername || undefined,
                    appPassword: updatedToAccount.appPassword || undefined,
                    appPin: updatedToAccount.appPin || undefined,
                    notes: updatedToAccount.notes || undefined,
                    nickname: updatedToAccount.nickname || undefined,
                },
                transferExpense,
                transferAmount: amount,
                userCurrency,
            };
        });

        console.info(`Transfer completed successfully: ${amount} ${result.userCurrency} from account ${fromAccountId} to account ${toAccountId} for user ${userId}`);

        return {
            success: true,
            message: `Successfully transferred ${amount} ${result.userCurrency} from ${result.fromAccount.bankName} to ${result.toAccount.bankName}`,
            data: {
                fromAccount: result.fromAccount as AccountInterface,
                toAccount: result.toAccount as AccountInterface,
                transferAmount: result.transferAmount
            }
        };
    } catch (error: any) {
        console.error(`Failed to transfer money:`, error);
        throw error;
    }
}

export async function getIncomeExpenseAccountBalanceActivityLogs(
    limit: number = 150
): Promise<IncomeExpenseAccountActivityRow[]> {
    try {
        const session = await getAuthenticatedSession();
        const userId = getUserIdFromSession(session.user.id);

        const rows = await prisma.activityLog.findMany({
            where: {
                userId,
                OR: ACCOUNT_BALANCE_ACTIVITY_SOURCES.map((source) => ({
                    metadata: {
                        path: ["source"],
                        equals: source,
                    },
                })),
            },
            orderBy: { createdAt: "desc" },
            take: Math.min(Math.max(limit, 1), 500),
        });

        return rows.map((r) => ({
            id: r.id,
            createdAt: r.createdAt.toISOString(),
            action: r.action,
            entityType: r.entityType,
            entityId: r.entityId,
            description: r.description,
            category: r.category,
            metadata: r.metadata as Record<string, unknown> | null,
        }));
    } catch (error) {
        console.error("Failed to fetch account balance activity logs:", error);
        throw new Error("Failed to fetch account activity");
    }
}

/** Delete only the signed-in user's oldest balance activity records. */
export async function deleteOldestAccountBalanceActivityLogs(appLockPassword: string): Promise<number> {
    const userId = await requireAppLockPassword(appLockPassword);

    return prisma.$transaction(async (tx) => {
        const where = {
            userId,
            OR: ACCOUNT_BALANCE_ACTIVITY_SOURCES.map((source) => ({
                metadata: { path: ["source"], equals: source },
            })),
        };
        const oldest = await tx.activityLog.findMany({
            where,
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            take: 25,
            select: { id: true },
        });
        if (!oldest.length) return 0;
        const result = await tx.activityLog.deleteMany({
            where: { ...where, id: { in: oldest.map((row) => row.id) } },
        });
        return result.count;
    });
}
