"use server";

import { createExpenseInTransaction } from "../../../utils/createExpenseInTransaction";
import { revalidatePath } from "next/cache";
import { Expense } from "../../../types/financial";
import prisma from "@repo/db/client";
import { getServerSession } from "next-auth";
import { authOptions } from "../../../lib/auth";
import { getLockedLedgerCurrency } from "../../../utils/ledgerCurrency";
import {
    assertCurrencyCode,
    normalizeSupportedCurrency,
} from "../../../utils/currency";

// Helper function to serialize transaction location data
function serializeTransactionLocation(location: any) {
    if (!location) return null;
    return {
        ...location,
        latitude: location.latitude ? Number(location.latitude) : null,
        longitude: location.longitude ? Number(location.longitude) : null,
    };
}
import { 
    parseCSV, 
    parseDate, 
    parseAmount, 
    parseTags, 
    mapRowToObject,
    mergeLocationAndLinksFromRow,
    parseOptionalMapCoordinates
} from "../../../utils/csvUtils";
import { 
    parseCategoriesCSV, 
    type ParsedCategoryData 
} from "../../../utils/csvImportCategories";
import { 
    ImportResult, 
    ImportExpenseRow, 
    BulkOperationResult 
} from "../../../types/bulkImport";
import { getUserIdFromSession } from "../../../utils/auth";
import { convertForDisplayWithDbRates } from "../../../utils/currencyDisplayServer";
import { autoBookmarkHighValueTransaction, handleBookmarkOnAmountChange } from "../../../utils/autoBookmarkUtils";
import { logAccountBalanceFromTransaction } from "../../../utils/accountActivityLog";
import { assertOwnedAccount } from "../../../utils/ledgerCurrency";
import { financialWriteErrorMessage } from "../../../utils/financial-write-errors";
import { requireAppLockPassword } from "../../../lib/security/require-app-lock-password";
import {
    ActivityAction,
    ActivityCategory,
    ActivityEntityType,
} from "@prisma/client";

export async function getExpenses() {
    try {
        const session = await getServerSession(authOptions);
        if (!session) {
            throw new Error("Unauthorized");
        }

        const userId = getUserIdFromSession(session.user.id);

        const expenses = await prisma.expense.findMany({
            where: {
                userId: userId
            },
            include: {
                category: true,
                account: true,
                user: true,
                transactionLocation: true
            },
            orderBy: {
                date: 'desc'
            }
        });

        // Get all bookmarks for this user's expenses
        const bookmarkedExpenses = await prisma.transactionBookmark.findMany({
            where: {
                userId: userId,
                transactionType: 'EXPENSE'
            }
        });

        const bookmarkedExpenseIds = new Set(bookmarkedExpenses.map(b => b.transactionId));

        // Transform Prisma result to match our Expense type
        return expenses.map(expense => ({
            ...expense,
            amount: parseFloat(expense.amount.toString()),
            accountAmount: expense.accountAmount === null ? null : Number(expense.accountAmount),
            appliedExchangeRate: expense.appliedExchangeRate === null ? null : Number(expense.appliedExchangeRate),
            currency: expense.currency,
            date: new Date(expense.date),
            createdAt: new Date(expense.createdAt),
            updatedAt: new Date(expense.updatedAt),
            isBookmarked: bookmarkedExpenseIds.has(expense.id),
            // Ensure tags, location, and notes are properly handled
            tags: expense.tags || [],
            location: expense.location || [],
            notes: expense.notes || null, // Explicitly handle notes
            transactionLocation: expense.transactionLocation
                ? serializeTransactionLocation(expense.transactionLocation)
                : null,
            // Convert account balance from Decimal to number
            account: expense.account ? {
                ...expense.account,
                balance: parseFloat(expense.account.balance.toString()),
                accountOpeningDate: new Date(expense.account.accountOpeningDate),
                createdAt: new Date(expense.account.createdAt),
                updatedAt: new Date(expense.account.updatedAt)
            } : null
        })) as Expense[];
    } catch (error) {
        console.error("Failed to fetch expenses:", error);
        throw new Error("Failed to fetch expenses");
    }
}

export async function createExpense(data: Omit<Expense, 'id' | 'createdAt' | 'updatedAt'>) {
    try {
        const session = await getServerSession(authOptions);
        if (!session) {
            throw new Error("Unauthorized");
        }

        const userId = getUserIdFromSession(session.user.id);

        // Get user's preferred currency
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { currency: true }
        });

        // Use a transaction to ensure both expense and account balance are updated atomically
        const result = await prisma.$transaction(async (tx) => {
            return createExpenseInTransaction(tx, data, userId, user);
        });

        revalidatePath("/(dashboard)/expenses");
        revalidatePath("/(dashboard)/accounts");

        console.info(`Expense created successfully: ${data.title} - $${data.amount} for user ${userId}`);

        // Auto-bookmark high-value expense
        let isBookmarked = false;
        try {
            await autoBookmarkHighValueTransaction(
                result.id,
                'EXPENSE',
                data.title,
                data.amount
            );
            // Check if it was actually bookmarked
            const { isTransactionBookmarked } = await import('../../transactions/actions/transaction-bookmarks');
            isBookmarked = await isTransactionBookmarked('EXPENSE', result.id);
        } catch (error) {
            console.error("Failed to auto-bookmark high-value expense:", error);
            // Don't fail the entire operation if bookmarking fails
        }

        // Trigger notification checks
        try {
            const { 
                checkLowBalanceAlerts, 
                checkSpendingAlerts,
                generateNotificationsForUser
            } = await import('../../../actions/notifications');
            
            // Use the comprehensive check to ensure all notification types are evaluated
            await generateNotificationsForUser(userId);
        } catch (error) {
            console.error("Failed to check notifications after expense creation:", error);
        }

        // Transform Prisma result to match our Expense type
        return {
            ...result,
            amount: parseFloat(result.amount.toString()),
            accountAmount: result.accountAmount === null ? null : Number(result.accountAmount),
            appliedExchangeRate: result.appliedExchangeRate === null ? null : Number(result.appliedExchangeRate),
            currency: result.currency,
            date: new Date(result.date),
            createdAt: new Date(result.createdAt),
            updatedAt: new Date(result.updatedAt),
            isBookmarked,
            // Convert account balance from Decimal to number
            account: result.account ? {
                ...result.account,
                balance: parseFloat(result.account.balance.toString()),
                accountOpeningDate: new Date(result.account.accountOpeningDate),
                createdAt: new Date(result.account.createdAt),
                updatedAt: new Date(result.account.updatedAt)
            } : null
        } as Expense;
    } catch (error) {
        console.error(`Failed to create expense: ${data.title}`, error);
        throw new Error(financialWriteErrorMessage(error, "Failed to create expense"));
    }
}

export async function updateExpense(id: number, data: Partial<Omit<Expense, 'id' | 'createdAt' | 'updatedAt'>>) {
    try {
        const session = await getServerSession(authOptions);
        if (!session) {
            throw new Error("Unauthorized");
        }

        const userId = getUserIdFromSession(session.user.id);

        // Verify the expense belongs to the user
        const existingExpense = await prisma.expense.findFirst({
            where: {
                id,
                userId: userId,
            },
        });

        if (!existingExpense) {
            console.error(`Expense update failed - not found or unauthorized: ${id} for user ${userId}`);
            throw new Error("Expense not found or unauthorized");
        }

        const updateData: any = {};
        
        if (data.title !== undefined) updateData.title = data.title;
        if (data.description !== undefined) updateData.description = data.description;
        if (data.amount !== undefined) updateData.amount = data.amount;
        if (data.currency !== undefined) updateData.currency = data.currency;
        if (data.date !== undefined) updateData.date = data.date;
        if (data.categoryId !== undefined) updateData.category = { connect: { id: data.categoryId } };
        if (data.accountId !== undefined) {
            updateData.account = (data.accountId === null) ? { disconnect: true } : { connect: { id: data.accountId } };
        }
        if (data.tags !== undefined) updateData.tags = data.tags;
        if (data.location !== undefined) updateData.location = data.location;
        if (data.receipt !== undefined) updateData.receipt = data.receipt;
        if (data.notes !== undefined) updateData.notes = data.notes;
        if (data.isRecurring !== undefined) updateData.isRecurring = data.isRecurring;
        if (data.recurringFrequency !== undefined) updateData.recurringFrequency = data.recurringFrequency;

        // Use a transaction to handle expense update and account balance changes
        const result = await prisma.$transaction(async (tx) => {
            // Handle transaction location update if provided
            if ((data as any).transactionLocationId !== undefined) {
                const locationId = (data as any).transactionLocationId;
                updateData.transactionLocation = locationId
                    ? { connect: { id: locationId } }
                    : { disconnect: true };
            } else if ((data as any).transactionLocation?.id === -1) {
                const newLocationData = (data as any).transactionLocation;
                const newLocation = await tx.transactionLocation.create({
                    data: {
                        latitude: newLocationData.latitude,
                        longitude: newLocationData.longitude,
                        userId: userId
                    }
                });
                updateData.transactionLocation = { connect: { id: newLocation.id } };
            } else if ((data as any).transactionLocation === null) {
                updateData.transactionLocation = { disconnect: true };
            }

            const userCurrency = await getLockedLedgerCurrency(tx, userId);
            const oldAmount = parseFloat(existingExpense.amount.toString());
            const oldCurrency = assertCurrencyCode(existingExpense.currency);
            const newAmount = data.amount !== undefined ? data.amount : oldAmount;
            const newCurrency = assertCurrencyCode(
                data.currency !== undefined ? data.currency : oldCurrency
            );
            const oldAccountId = existingExpense.accountId;
            // Transfer / zero-impact markers: amount 0 with zero snapshots.
            const isTransferMarker =
                Number(existingExpense.amount) === 0 &&
                existingExpense.accountAmount !== null &&
                Number(existingExpense.accountAmount) === 0 &&
                existingExpense.appliedExchangeRate !== null &&
                Number(existingExpense.appliedExchangeRate) === 0;
            const newAccountId =
                data.accountId !== undefined ? data.accountId : oldAccountId;
            if (newAccountId) {
                await assertOwnedAccount(tx, userId, newAccountId);
            }
            const oldAmountConverted = existingExpense.accountAmount !== null
                ? parseFloat(existingExpense.accountAmount.toString())
                : await convertForDisplayWithDbRates(
                    oldAmount,
                    oldCurrency,
                    userCurrency,
                    userId
                );
            const amountActuallyChanged =
                data.amount !== undefined && Number(data.amount) !== oldAmount;
            const currencyActuallyChanged =
                data.currency !== undefined &&
                assertCurrencyCode(data.currency) !== oldCurrency;
            const accountActuallyChanged =
                data.accountId !== undefined && data.accountId !== oldAccountId;
            if (
                isTransferMarker &&
                (amountActuallyChanged ||
                    currencyActuallyChanged ||
                    accountActuallyChanged)
            ) {
                throw new Error(
                    "Transfer tracking rows cannot change amount, currency, or account. Manage transfers from Accounts."
                );
            }
            const hasImpactBoundaryChanged =
                amountActuallyChanged ||
                currencyActuallyChanged ||
                accountActuallyChanged;
            const isHistoricalZeroImpact = isTransferMarker;
            const newAmountConverted = hasImpactBoundaryChanged && newAccountId
                ? isHistoricalZeroImpact
                    ? 0
                    : await convertForDisplayWithDbRates(
                        newAmount,
                        newCurrency,
                        userCurrency,
                        userId
                    )
                : oldAmountConverted;
            if (hasImpactBoundaryChanged) {
                updateData.accountAmount = newAccountId ? newAmountConverted : null;
                updateData.accountCurrency = newAccountId ? userCurrency : null;
                updateData.appliedExchangeRate =
                    isHistoricalZeroImpact && newAccountId
                        ? 0
                        : newAccountId && newAmount !== 0
                        ? newAmountConverted / newAmount
                        : null;
            }

            // Update the expense
            const expense = await tx.expense.update({
                where: { id },
                data: updateData,
                include: {
                    category: true,
                    account: true,
                    user: true,
                    transactionLocation: true
                }
            });

            // Serialize the transaction location to avoid Decimal serialization issues
            if (expense.transactionLocation) {
                expense.transactionLocation = serializeTransactionLocation(expense.transactionLocation);
            }

            // Handle TransactionImage updates if receipt changed
            if (data.receipt !== undefined) {
                // First, deactivate any existing images for this expense
                await tx.transactionImage.updateMany({
                    where: {
                        transactionType: 'EXPENSE',
                        transactionId: id,
                        userId: userId,
                        isActive: true
                    },
                    data: {
                        isActive: false
                    }
                });

                // Create new image record if new receipt URL is provided
                if (data.receipt) {
                    try {
                        await tx.transactionImage.create({
                            data: {
                                imageUrl: data.receipt,
                                fileName: `expense-receipt-${expense.id}`,
                                transactionType: 'EXPENSE',
                                transactionId: expense.id,
                                description: `Receipt for ${data.title || expense.title}`,
                                userId: userId
                            }
                        });
                    } catch (imageError) {
                        console.error('Failed to create transaction image record during update:', imageError);
                        // Don't fail the entire transaction if image record creation fails
                    }
                }
            }

            // Same linked account: adjust balance only when amount/currency actually changed.
            if (
                (amountActuallyChanged || currencyActuallyChanged) &&
                oldAccountId === newAccountId &&
                oldAccountId
            ) {
                const amountDifference = newAmountConverted - oldAmountConverted;
                if (amountDifference !== 0) {
                    const nominalAmountChanged =
                        data.amount !== undefined &&
                        parseFloat(String(data.amount)) !== oldAmount;
                    const currencyCodeChanged =
                        data.currency !== undefined &&
                        data.currency !== oldCurrency;
                    const updateReason =
                        nominalAmountChanged && currencyCodeChanged
                            ? "expense_update_amount_currency"
                            : currencyCodeChanged
                              ? "expense_update_currency"
                              : nominalAmountChanged
                                ? "expense_update_amount"
                                : "expense_update_display_adjustment";

                    // For expenses: if amount increased, decrease balance more; if decreased, increase balance
                    await tx.account.update({
                        where: { id: oldAccountId },
                        data: {
                            balance: {
                                decrement: amountDifference
                            }
                        }
                    });
                    const acc = await tx.account.findUnique({
                        where: { id: oldAccountId },
                        select: { bankName: true, holderName: true },
                    });
                    if (acc) {
                        await logAccountBalanceFromTransaction(tx, {
                            userId,
                            action: ActivityAction.UPDATE,
                            entityType: ActivityEntityType.EXPENSE,
                            entityId: id,
                            category: ActivityCategory.TRANSACTION,
                            accountId: oldAccountId,
                            accountBankName: acc.bankName,
                            holderName: acc.holderName,
                            balanceDeltaUserCurrency: -amountDifference,
                            userCurrency,
                            transactionTitle: expense.title,
                            transactionAmountOriginal: newAmount,
                            transactionCurrency: newCurrency,
                            reason: updateReason,
                        });
                    }
                }
            }
            // If account changed
            else if (data.accountId !== undefined && oldAccountId !== newAccountId) {
                // Add back to old account (expense no longer from that account)
                if (oldAccountId) {
                    await tx.account.update({
                        where: { id: oldAccountId },
                        data: {
                            balance: {
                                increment: oldAmountConverted
                            }
                        }
                    });
                    const accOld = await tx.account.findUnique({
                        where: { id: oldAccountId },
                        select: { bankName: true, holderName: true },
                    });
                    if (accOld) {
                        await logAccountBalanceFromTransaction(tx, {
                            userId,
                            action: ActivityAction.UPDATE,
                            entityType: ActivityEntityType.EXPENSE,
                            entityId: id,
                            category: ActivityCategory.TRANSACTION,
                            accountId: oldAccountId,
                            accountBankName: accOld.bankName,
                            holderName: accOld.holderName,
                            balanceDeltaUserCurrency: oldAmountConverted,
                            userCurrency,
                            transactionTitle: expense.title,
                            transactionAmountOriginal: oldAmount,
                            transactionCurrency: oldCurrency,
                            reason: "expense_update_account_from",
                        });
                    }
                }
                // Subtract from new account
                if (newAccountId) {
                    await tx.account.update({
                        where: { id: newAccountId },
                        data: {
                            balance: {
                                decrement: newAmountConverted
                            }
                        }
                    });
                    const accNew = await tx.account.findUnique({
                        where: { id: newAccountId },
                        select: { bankName: true, holderName: true },
                    });
                    if (accNew) {
                        await logAccountBalanceFromTransaction(tx, {
                            userId,
                            action: ActivityAction.UPDATE,
                            entityType: ActivityEntityType.EXPENSE,
                            entityId: id,
                            category: ActivityCategory.TRANSACTION,
                            accountId: newAccountId,
                            accountBankName: accNew.bankName,
                            holderName: accNew.holderName,
                            balanceDeltaUserCurrency: -newAmountConverted,
                            userCurrency,
                            transactionTitle: expense.title,
                            transactionAmountOriginal: newAmount,
                            transactionCurrency: newCurrency,
                            reason: "expense_update_account_to",
                        });
                    }
                }
            }

            return expense;
        });

        revalidatePath("/(dashboard)/expenses");
        revalidatePath("/(dashboard)/accounts");

        // Handle bookmark updates if amount changed
        if (data.amount !== undefined) {
            try {
                const oldAmount = parseFloat(existingExpense.amount.toString());
                const newAmount = data.amount;
                const title = data.title !== undefined ? data.title : existingExpense.title;
                
                await handleBookmarkOnAmountChange(
                    id,
                    'EXPENSE',
                    title,
                    oldAmount,
                    newAmount
                );
            } catch (error) {
                console.error("Failed to handle bookmark update for expense:", error);
                // Don't fail the entire operation if bookmarking fails
            }
        }

        console.info(`Expense updated successfully: ${id} for user ${userId}`);

        // Transform Prisma result to match our Expense type
        return {
            ...result,
            amount: parseFloat(result.amount.toString()),
            accountAmount: result.accountAmount === null ? null : Number(result.accountAmount),
            appliedExchangeRate: result.appliedExchangeRate === null ? null : Number(result.appliedExchangeRate),
            currency: result.currency,
            date: new Date(result.date),
            createdAt: new Date(result.createdAt),
            updatedAt: new Date(result.updatedAt),
            // Convert account balance from Decimal to number
            account: result.account ? {
                ...result.account,
                balance: parseFloat(result.account.balance.toString()),
                accountOpeningDate: new Date(result.account.accountOpeningDate),
                createdAt: new Date(result.account.createdAt),
                updatedAt: new Date(result.account.updatedAt)
            } : null
        } as Expense;
    } catch (error) {
        console.error(`Failed to update expense ${id}:`, error);
        throw new Error(financialWriteErrorMessage(error, "Failed to update expense"));
    }
}

export async function deleteExpense(id: number, appLockPassword: string) {
    try {
        const userId = await requireAppLockPassword(appLockPassword);

        // Use a transaction to handle expense deletion and account balance restoration
        await prisma.$transaction(async (tx) => {
            // Verify the expense belongs to the user and get its details
            const existingExpense = await tx.expense.findFirst({
                where: {
                    id,
                    userId: userId,
                },
            });

            if (!existingExpense) {
                throw new Error("Expense not found or unauthorized");
            }

            const userCurrency = await getLockedLedgerCurrency(tx, userId);

            // Delete any associated transaction images from database
            await tx.transactionImage.deleteMany({
                where: {
                    transactionType: 'EXPENSE',
                    transactionId: id,
                    userId: userId
                }
            });

            // Delete the expense
            await tx.expense.delete({
                where: { id },
            });

            // Transfer markers (amount 0 + zero snapshots) only track a move already
            // applied via Accounts; deleting them must not touch balances.
            const isTransferMarker =
                Number(existingExpense.amount) === 0 &&
                existingExpense.accountAmount !== null &&
                Number(existingExpense.accountAmount) === 0 &&
                existingExpense.appliedExchangeRate !== null &&
                Number(existingExpense.appliedExchangeRate) === 0;

            if (existingExpense.accountId && !isTransferMarker) {
                const expenseAmount = parseFloat(existingExpense.amount.toString());
                const convertedAmount = existingExpense.accountAmount !== null
                    ? parseFloat(existingExpense.accountAmount.toString())
                    : await convertForDisplayWithDbRates(
                        expenseAmount,
                        existingExpense.currency,
                        userCurrency,
                        userId
                    );

                if (convertedAmount !== 0) {
                    await tx.account.update({
                        where: { id: existingExpense.accountId },
                        data: {
                            balance: {
                                increment: convertedAmount
                            }
                        }
                    });
                    const acc = await tx.account.findUnique({
                        where: { id: existingExpense.accountId },
                        select: { bankName: true, holderName: true },
                    });
                    if (acc) {
                        await logAccountBalanceFromTransaction(tx, {
                            userId,
                            action: ActivityAction.DELETE,
                            entityType: ActivityEntityType.EXPENSE,
                            entityId: id,
                            category: ActivityCategory.TRANSACTION,
                            accountId: existingExpense.accountId,
                            accountBankName: acc.bankName,
                            holderName: acc.holderName,
                            balanceDeltaUserCurrency: convertedAmount,
                            userCurrency,
                            transactionTitle: existingExpense.title,
                            transactionAmountOriginal: expenseAmount,
                            transactionCurrency: existingExpense.currency,
                            reason: "expense_delete",
                        });
                    }
                }
            }
        });

        revalidatePath("/(dashboard)/expenses");
        revalidatePath("/(dashboard)/accounts");

        console.info(`Expense deleted successfully: ${id} for user ${userId}`);
        return { success: true };
    } catch (error) {
        console.error(`Failed to delete expense ${id}:`, error);
        throw new Error(financialWriteErrorMessage(error, "Failed to delete expense"));
    }
}

export async function getExpensesByCategory(categoryId: number) {
    try {
        const session = await getServerSession(authOptions);
        if (!session) {
            throw new Error("Unauthorized");
        }

        const userId = getUserIdFromSession(session.user.id);

        const expenses = await prisma.expense.findMany({
            where: {
                categoryId,
                userId: userId
            },
            include: {
                category: true,
                account: true,
                user: true,
                transactionLocation: true
            },
            orderBy: {
                date: 'desc'
            }
        });

        // Transform Prisma result to match our Expense type
        return expenses.map(expense => ({
            ...expense,
            amount: parseFloat(expense.amount.toString()),
            accountAmount: expense.accountAmount === null ? null : Number(expense.accountAmount),
            appliedExchangeRate: expense.appliedExchangeRate === null ? null : Number(expense.appliedExchangeRate),
            currency: expense.currency,
            date: new Date(expense.date),
            createdAt: new Date(expense.createdAt),
            updatedAt: new Date(expense.updatedAt),
            transactionLocation: expense.transactionLocation
                ? serializeTransactionLocation(expense.transactionLocation)
                : null,
            // Convert account balance from Decimal to number
            account: expense.account ? {
                ...expense.account,
                balance: parseFloat(expense.account.balance.toString()),
                accountOpeningDate: new Date(expense.account.accountOpeningDate),
                createdAt: new Date(expense.account.createdAt),
                updatedAt: new Date(expense.account.updatedAt)
            } : null
        })) as Expense[];
    } catch (error) {
        console.error(`Failed to fetch expenses by category ${categoryId}:`, error);
        throw new Error("Failed to fetch expenses by category");
    }
}

export async function getExpensesByDateRange(startDate: Date, endDate: Date) {
    try {
        const session = await getServerSession(authOptions);
        if (!session) {
            throw new Error("Unauthorized");
        }

        const userId = getUserIdFromSession(session.user.id);

        const expenses = await prisma.expense.findMany({
            where: {
                date: {
                    gte: startDate,
                    lte: endDate
                },
                userId: userId
            },
            include: {
                category: true,
                account: true,
                user: true,
                transactionLocation: true
            },
            orderBy: {
                date: 'desc'
            }
        });

        // Transform Prisma result to match our Expense type
        return expenses.map(expense => ({
            ...expense,
            amount: parseFloat(expense.amount.toString()),
            accountAmount: expense.accountAmount === null ? null : Number(expense.accountAmount),
            appliedExchangeRate: expense.appliedExchangeRate === null ? null : Number(expense.appliedExchangeRate),
            currency: expense.currency,
            date: new Date(expense.date),
            createdAt: new Date(expense.createdAt),
            updatedAt: new Date(expense.updatedAt),
            transactionLocation: expense.transactionLocation
                ? serializeTransactionLocation(expense.transactionLocation)
                : null,
            // Convert account balance from Decimal to number
            account: expense.account ? {
                ...expense.account,
                balance: parseFloat(expense.account.balance.toString()),
                accountOpeningDate: new Date(expense.account.accountOpeningDate),
                createdAt: new Date(expense.account.createdAt),
                updatedAt: new Date(expense.account.updatedAt)
            } : null
        })) as Expense[];
    } catch (error) {
        console.error(`Failed to fetch expenses by date range:`, error);
        throw new Error("Failed to fetch expenses by date range");
    }
}

// Removed duplicate types and functions - now using centralized utilities

// Helper function to validate and transform CSV row
async function validateAndTransformRow(
    row: string[], 
    headers: string[], 
    userId: number,
    categories: any[],
    accounts: any[],
    defaultAccountId?: number,
    userCurrency?: string
): Promise<ImportExpenseRow> {
    // Map CSV columns to object using utility
    const rowData = mapRowToObject(row, headers);

    // Validate required fields
    if (!rowData.title) {
        throw new Error('Title is required');
    }
    
    if (!rowData.categoryname && !rowData.category) {
        throw new Error('Category is required');
    }

    // Parse and validate using utilities
    const amount = parseAmount(
        rowData["amount(original)"] || rowData.amount || ''
    );
    const parsedDate = parseDate(rowData.date || '');
    const tags = parseTags(rowData.tags || '');

    // Find or validate category
    const categoryName = rowData.categoryname || rowData.category || '';
    const category = categories.find(c => 
        c.name && categoryName && c.name.toLowerCase() === categoryName.toLowerCase()
    );
    
    if (!category) {
        throw new Error(`Category '${categoryName}' not found`);
    }

    // Find account if specified, otherwise use default
    let accountId = null;
    if (rowData.accountname || rowData.account) {
        const accountName = (rowData.accountname || rowData.account || '');
        const account = accounts.find(a => {
            if (!accountName) return false;
            
            // First try to match against the exported format: "holderName - bankName"
            const exportedFormat = `${a.holderName} - ${a.bankName}`;
            if (exportedFormat.toLowerCase() === accountName.toLowerCase()) {
                return true;
            }
            
            // Fallback: Match against individual components
            const holderNameMatch = a.holderName && a.holderName.toLowerCase() === accountName.toLowerCase();
            const bankNameMatch = a.bankName && a.bankName.toLowerCase() === accountName.toLowerCase();
            const accountNumberMatch = a.accountNumber && a.accountNumber.toLowerCase() === accountName.toLowerCase();
            
            return holderNameMatch || bankNameMatch || accountNumberMatch;
        });
        
        if (account) {
            accountId = account.id;
        }
        // If account is not found, we'll continue without an account (no error thrown)
        // This allows expenses to be imported even if account names don't match exactly
    } else if (defaultAccountId) {
        // Use default account if no account specified in CSV
        accountId = defaultAccountId;
    }

    // Parse bookmark status
    const isBookmarked = rowData.isbookmarked?.toLowerCase() === 'yes' || 
                         rowData.isbookmarked?.toLowerCase() === 'true' || 
                         false;

    const locationEntries = mergeLocationAndLinksFromRow(rowData.location || '', rowData.links || '');
    const mapCoords = parseOptionalMapCoordinates(rowData);
    const receiptRaw = (rowData.receipt || '').trim();

    return {
        title: rowData.title,
        description: rowData.description || '',
        amount,
        currency: assertCurrencyCode(
            rowData.originalcurrency ||
            rowData.currency ||
            normalizeSupportedCurrency(userCurrency)
        ),
        date: parsedDate,
        categoryName: category.name,
        categoryId: category.id,
        accountId,
        tags,
        location: locationEntries,
        transactionLocation: mapCoords
            ? { id: -1, latitude: mapCoords.latitude, longitude: mapCoords.longitude }
            : undefined,
        notes: rowData.notes || '',
        receipt: receiptRaw || undefined,
        isRecurring: rowData.isrecurring?.toLowerCase() === 'true' || false,
        recurringFrequency: rowData.recurringfrequency || null,
        isBookmarked,
        userId
    };
}

export async function bulkImportExpenses(csvText: string, defaultAccountId?: number): Promise<ImportResult> {
    try {
        const session = await getServerSession(authOptions);
        if (!session) {
            throw new Error("Unauthorized");
        }

        const userId = getUserIdFromSession(session.user.id);

        // Parse CSV
        const rows = parseCSV(csvText);
        if (rows.length === 0) {
            throw new Error("CSV file is empty");
        }

        const headers = rows[0]?.map((h: string) => h?.toLowerCase().replace(/\s+/g, '') || '') || [];
        const dataRows = rows.slice(1);

        // Get user's preferred currency, categories and accounts for validation
        const [categories, accounts] = await Promise.all([
            prisma.category.findMany({
                where: { 
                    type: 'EXPENSE',
                    userId: userId
                }
            }),
            prisma.account.findMany({
                where: { userId: userId }
            })
        ]);

        const result: ImportResult = {
            success: false,
            importedCount: 0,
            errors: [],
            skippedCount: 0
        };

        // Process rows individually to avoid long-running transactions
        // Pre-validate all rows first to avoid partial imports
        const validatedRows: Array<{
            data: ImportExpenseRow;
            rowIndex: number;
            originalRow: string[];
            hasExplicitCurrency: boolean;
        }> = [];
        const currencyColumnIndex = headers.indexOf('currency');

        for (let i = 0; i < dataRows.length; i++) {
            const rowIndex = i + 2; // +2 for header and 1-based indexing
            const row = dataRows[i];

            if (!row) continue;

            try {
                // Skip empty rows - safely handle undefined cells
                if (row.every((cell: string) => !cell || (typeof cell === 'string' && !cell.trim()))) {
                    result.skippedCount++;
                    continue;
                }

                // Validate and transform row
                const expenseData = await validateAndTransformRow(
                    row, 
                    headers, 
                    userId, 
                    categories, 
                    accounts,
                    defaultAccountId,
                    undefined
                );

                validatedRows.push({
                    data: expenseData,
                    rowIndex,
                    originalRow: row,
                    hasExplicitCurrency: currencyColumnIndex >= 0 && Boolean(row[currencyColumnIndex]?.trim()),
                });

            } catch (error) {
                result.errors.push({
                    row: rowIndex,
                    error: error instanceof Error ? error.message : 'Unknown error',
                    data: row
                });
            }
        }

        // Process validated rows in smaller batches with shorter transactions
        const BATCH_SIZE = 10; // Reduced batch size
        const batches: typeof validatedRows[] = [];
        
        for (let i = 0; i < validatedRows.length; i += BATCH_SIZE) {
            batches.push(validatedRows.slice(i, i + BATCH_SIZE));
        }

        // Process each batch in a separate transaction to avoid timeouts
        for (const batch of batches) {
            try {
                await prisma.$transaction(async (tx) => {
                    const lockedLedgerCurrency = await getLockedLedgerCurrency(tx, userId);
                    for (const validatedRow of batch) {
                        const createData: any = {
                            title: validatedRow.data.title,
                            description: validatedRow.data.description,
                            amount: validatedRow.data.amount,
                            currency: validatedRow.hasExplicitCurrency
                                ? validatedRow.data.currency
                                : lockedLedgerCurrency,
                            date: validatedRow.data.date,
                            category: {
                                connect: { id: validatedRow.data.categoryId }
                            },
                            user: {
                                connect: { id: userId }
                            },
                            tags: validatedRow.data.tags,
                            location: validatedRow.data.location,
                            notes: validatedRow.data.notes,
                            isRecurring: validatedRow.data.isRecurring || false
                        };

                        if (validatedRow.data.receipt) {
                            createData.receipt = validatedRow.data.receipt;
                        }

                        if (validatedRow.data.accountId) {
                            createData.account = {
                                connect: { id: validatedRow.data.accountId }
                            };
                            // Historical import: leave snapshots null so display
                            // falls back to native amount (do not stamp 0 like transfers).
                            createData.accountAmount = null;
                            createData.accountCurrency = null;
                            createData.appliedExchangeRate = null;
                        }

                        if (validatedRow.data.recurringFrequency) {
                            createData.recurringFrequency = validatedRow.data.recurringFrequency;
                        }

                        if (validatedRow.data.transactionLocation) {
                            const { latitude, longitude } = validatedRow.data.transactionLocation;
                            const newLoc = await tx.transactionLocation.create({
                                data: {
                                    latitude,
                                    longitude,
                                    userId
                                }
                            });
                            createData.transactionLocation = { connect: { id: newLoc.id } };
                        }

                        const expense = await tx.expense.create({
                            data: createData
                        });

                        if (validatedRow.data.receipt) {
                            try {
                                await tx.transactionImage.create({
                                    data: {
                                        imageUrl: validatedRow.data.receipt,
                                        fileName: `expense-receipt-${expense.id}`,
                                        transactionType: 'EXPENSE',
                                        transactionId: expense.id,
                                        description: `Receipt for ${validatedRow.data.title}`,
                                        userId
                                    }
                                });
                            } catch (imageError) {
                                console.error('Failed to create transaction image during bulk import:', imageError);
                            }
                        }

                        // Bulk CSV import: do not adjust linked account balances (historical records only).

                        // Create bookmark if needed
                        if (validatedRow.data.isBookmarked) {
                            try {
                                await tx.transactionBookmark.upsert({
                                    where: {
                                        transactionType_transactionId_userId: {
                                            transactionType: 'EXPENSE',
                                            transactionId: expense.id,
                                            userId: userId
                                        }
                                    },
                                    update: {
                                        title: expense.title,
                                        description: expense.description,
                                        notes: expense.notes,
                                        tags: expense.tags,
                                    },
                                    create: {
                                        transactionType: 'EXPENSE',
                                        transactionId: expense.id,
                                        title: expense.title,
                                        description: expense.description,
                                        notes: expense.notes,
                                        tags: expense.tags,
                                        userId: userId
                                    }
                                });
                                console.log(`Bookmark created for expense: ${expense.title} (ID: ${expense.id})`);
                            } catch (bookmarkError) {
                                console.error(`Failed to create bookmark for expense ${expense.id}:`, bookmarkError);
                                // Don't fail the entire batch if bookmark creation fails
                            }
                        }

                    }
                }, {
                    timeout: 30000, // 30 second timeout per batch
                });
                result.importedCount += batch.length;
            } catch (error) {
                // If a batch fails, add errors for all rows in that batch
                batch.forEach(validatedRow => {
                    result.errors.push({
                        row: validatedRow.rowIndex,
                        error: financialWriteErrorMessage(error, error instanceof Error ? error.message : "Unknown error during batch import"),
                        data: validatedRow.originalRow
                    });
                });
            }
        }

        result.success = result.importedCount > 0;

        revalidatePath("/(dashboard)/expenses");
        revalidatePath("/(dashboard)/accounts");

        return result;

    } catch (error) {
        throw new Error(error instanceof Error ? error.message : "Failed to import expenses");
    }
}

export async function bulkDeleteExpenses(expenseIds: number[], appLockPassword: string) {
    try {
        const userId = await requireAppLockPassword(appLockPassword);

        // Verify all expenses belong to the user and get expense details for account balance updates
        const existingExpenses = await prisma.expense.findMany({
            where: {
                id: { in: expenseIds },
                userId: userId,
            },
            include: {
                account: true
            }
        });

        if (existingExpenses.length !== expenseIds.length) {
            throw new Error("Some expenses not found or unauthorized");
        }

        // Use a transaction to ensure both expense deletion and account balance updates
        await prisma.$transaction(async (tx) => {
            const userCurrency = await getLockedLedgerCurrency(tx, userId);

            // Delete any associated transaction images from database
            await tx.transactionImage.deleteMany({
                where: {
                    transactionType: 'EXPENSE',
                    transactionId: { in: expenseIds },
                    userId: userId
                }
            });

            // Delete the expenses
            await tx.expense.deleteMany({
                where: { 
                    id: { in: expenseIds },
                    userId: userId
                }
            });

            // Update account balances (increase by expense amounts since expenses are removed).
            // Skip transfer markers — deleting them must not reverse the Accounts transfer.
            const accountUpdates = new Map<number, number>();
            
            for (const expense of existingExpenses) {
                const isTransferMarker =
                    Number(expense.amount) === 0 &&
                    expense.accountAmount !== null &&
                    Number(expense.accountAmount) === 0 &&
                    expense.appliedExchangeRate !== null &&
                    Number(expense.appliedExchangeRate) === 0;
                if (!expense.accountId || isTransferMarker) continue;

                const expenseAmount = parseFloat(expense.amount.toString());
                const convertedAmount = expense.accountAmount !== null
                    ? parseFloat(expense.accountAmount.toString())
                    : await convertForDisplayWithDbRates(
                        expenseAmount,
                        expense.currency,
                        userCurrency,
                        userId
                    );
                if (convertedAmount === 0) continue;
                const currentTotal = accountUpdates.get(expense.accountId) || 0;
                accountUpdates.set(expense.accountId, currentTotal + convertedAmount);
            }

            // Apply account balance updates
            const accountExpenseIds = new Map<number, number[]>();
            existingExpenses.forEach((exp) => {
                if (exp.accountId) {
                    const list = accountExpenseIds.get(exp.accountId) || [];
                    list.push(exp.id);
                    accountExpenseIds.set(exp.accountId, list);
                }
            });

            for (const [accountId, totalAmount] of accountUpdates) {
                await tx.account.update({
                    where: { id: accountId },
                    data: {
                        balance: {
                            increment: totalAmount
                        }
                    }
                });
                const acc = await tx.account.findUnique({
                    where: { id: accountId },
                    select: { bankName: true, holderName: true },
                });
                const expIds = accountExpenseIds.get(accountId) || [];
                if (acc) {
                    await logAccountBalanceFromTransaction(tx, {
                        userId,
                        action: ActivityAction.BULK_DELETE,
                        entityType: ActivityEntityType.EXPENSE,
                        entityId: null,
                        category: ActivityCategory.BULK_OPERATION,
                        accountId,
                        accountBankName: acc.bankName,
                        holderName: acc.holderName,
                        balanceDeltaUserCurrency: totalAmount,
                        userCurrency,
                        transactionTitle: `${expIds.length} expense record(s) deleted`,
                        transactionAmountOriginal: totalAmount,
                        transactionCurrency: userCurrency,
                        reason: "bulk_delete_expense",
                        extraMetadata: { expenseIds: expIds },
                    });
                }
            }
        });

        revalidatePath("/(dashboard)/expenses");
        revalidatePath("/(dashboard)/accounts");
        
        return { 
            success: true, 
            deletedCount: existingExpenses.length 
        };
    } catch (error) {
        throw new Error(financialWriteErrorMessage(error, "Failed to delete expenses"));
    }
}

export async function importCorrectedRow(
    row: string[], 
    headers: string[], 
    defaultAccountId?: number
): Promise<{ success: boolean; error?: string; expense?: any }> {
    try {
        const session = await getServerSession(authOptions);
        if (!session) {
            throw new Error("Unauthorized");
        }

        const userId = getUserIdFromSession(session.user.id);

        // Get user's preferred currency, categories and accounts for validation
        const [user, categories, accounts] = await Promise.all([
            prisma.user.findUnique({
                where: { id: userId },
                select: { currency: true }
            }),
            prisma.category.findMany({
                where: { 
                    type: 'EXPENSE',
                    userId: userId
                }
            }),
            prisma.account.findMany({
                where: { userId: userId }
            })
        ]);

        // Use a transaction to create the expense and update account balance
        const result = await prisma.$transaction(async (tx) => {
            const lockedLedgerCurrency = await getLockedLedgerCurrency(tx, userId);
            // Validate and transform row
            const expenseData = await validateAndTransformRow(
                row, 
                headers, 
                userId, 
                categories, 
                accounts,
                defaultAccountId,
                lockedLedgerCurrency
            );
            const currencyColumnIndex = headers.findIndex(
                (header) => header.toLowerCase().replace(/\s+/g, '') === 'currency'
            );
            const hasExplicitCurrency =
                currencyColumnIndex >= 0 && Boolean(row[currencyColumnIndex]?.trim());

            const createData: any = {
                title: expenseData.title,
                description: expenseData.description,
                amount: expenseData.amount,
                currency: hasExplicitCurrency ? expenseData.currency : lockedLedgerCurrency,
                date: expenseData.date,
                category: {
                    connect: { id: expenseData.categoryId }
                },
                user: {
                    connect: { id: userId }
                },
                tags: expenseData.tags,
                location: expenseData.location,
                notes: expenseData.notes,
                isRecurring: expenseData.isRecurring || false
            };

            if (expenseData.receipt) {
                createData.receipt = expenseData.receipt;
            }

            if (expenseData.accountId) {
                createData.account = {
                    connect: { id: expenseData.accountId }
                };
                // Historical import: leave snapshots null so display
                // falls back to native amount (do not stamp 0 like transfers).
                createData.accountAmount = null;
                createData.accountCurrency = null;
                createData.appliedExchangeRate = null;
            }

            if (expenseData.recurringFrequency) {
                createData.recurringFrequency = expenseData.recurringFrequency;
            }

            if (expenseData.transactionLocation) {
                const { latitude, longitude } = expenseData.transactionLocation;
                const newLoc = await tx.transactionLocation.create({
                    data: { latitude, longitude, userId }
                });
                createData.transactionLocation = { connect: { id: newLoc.id } };
            }

            const expense = await tx.expense.create({
                data: createData,
                include: {
                    category: true,
                    account: true,
                    user: true,
                    transactionLocation: true
                }
            });

            // Serialize the transaction location to avoid Decimal serialization issues
            if (expense.transactionLocation) {
                expense.transactionLocation = serializeTransactionLocation(expense.transactionLocation);
            }

            if (expenseData.receipt) {
                try {
                    await tx.transactionImage.create({
                        data: {
                            imageUrl: expenseData.receipt,
                            fileName: `expense-receipt-${expense.id}`,
                            transactionType: 'EXPENSE',
                            transactionId: expense.id,
                            description: `Receipt for ${expenseData.title}`,
                            userId
                        }
                    });
                } catch (imageError) {
                    console.error('Failed to create transaction image during corrected import:', imageError);
                }
            }

            // Corrected-row CSV import: do not adjust linked account balances.

            return expense;
        });

        revalidatePath("/(dashboard)/expenses");
        revalidatePath("/(dashboard)/accounts");

        return { 
            success: true, 
            expense: {
                ...result,
                amount: parseFloat(result.amount.toString()),
                accountAmount:
                    result.accountAmount === null
                        ? null
                        : Number(result.accountAmount),
                appliedExchangeRate:
                    result.appliedExchangeRate === null
                        ? null
                        : Number(result.appliedExchangeRate),
                currency: result.currency,
                date: new Date(result.date),
                createdAt: new Date(result.createdAt),
                updatedAt: new Date(result.updatedAt),
                account: result.account ? {
                    ...result.account,
                    balance: parseFloat(result.account.balance.toString()),
                    accountOpeningDate: new Date(result.account.accountOpeningDate),
                    createdAt: new Date(result.account.createdAt),
                    updatedAt: new Date(result.account.updatedAt)
                } : null
            }
        };

    } catch (error) {
        return { 
            success: false, 
            error: financialWriteErrorMessage(error, error instanceof Error ? error.message : 'Unknown error')
        };
    }
}

/**
 * Import categories from CSV data
 */
export async function importCategories(categoryData: ParsedCategoryData[]): Promise<{
    success: number;
    errors: Array<{ error: string; data: ParsedCategoryData }>;
}> {
    const session = await getServerSession(authOptions);
    if (!session) throw new Error("Unauthorized");

    const userId = getUserIdFromSession(session.user.id);
    let successCount = 0;
    const errors: Array<{ error: string; data: ParsedCategoryData }> = [];

    for (const category of categoryData) {
        try {
            // Check if category already exists
            const existingCategory = await prisma.category.findFirst({
                where: {
                    name: category.name,
                    type: category.type,
                    userId: userId
                }
            });

            if (existingCategory) {
                // Update existing category with new data
                await prisma.category.update({
                    where: { id: existingCategory.id },
                    data: {
                        color: category.color,
                        icon: category.icon
                    }
                });
                successCount++;
            } else {
                // Create new category
                await prisma.category.create({
                    data: {
                        name: category.name,
                        type: category.type,
                        color: category.color,
                        icon: category.icon,
                        userId: userId
                    }
                });
                successCount++;
            }
        } catch (error) {
            errors.push({
                error: error instanceof Error ? error.message : 'Unknown error',
                data: category
            });
        }
    }

    return {
        success: successCount,
        errors
    };
}

/**
 * Import categories from CSV file
 */
export async function bulkImportCategories(file: File): Promise<{
    success: number;
    errors: Array<{ row: number; error: string }>;
    importedCount: number;
}> {
    const text = await file.text();
    const parseResult = parseCategoriesCSV(text);

    if (!parseResult.success || !parseResult.categories) {
        return {
            success: 0,
            errors: parseResult.errors,
            importedCount: 0
        };
    }

    const importResult = await importCategories(parseResult.categories);

    // Transform import errors to include row numbers (estimate based on order)
    const transformedErrors = importResult.errors.map((error, index) => ({
        row: index + 2, // Estimate row number (header + data rows)
        error: error.error
    }));

    // Combine parse errors and import errors
    const allErrors = [...parseResult.errors, ...transformedErrors];

    return {
        success: importResult.success,
        errors: allErrors,
        importedCount: importResult.success
    };
}

/**
 * Combined import: Import categories first, then expenses
 */
export async function bulkImportExpensesWithCategories(
    expenseFile: File, 
    categoriesFile?: File, 
    defaultAccountId?: string
): Promise<{
    expenseImport: ImportResult;
    categoryImport?: {
        success: number;
        errors: Array<{ row: number; error: string }>;
        importedCount: number;
    };
}> {
    let categoryImportResult;

    // Import categories first if provided
    if (categoriesFile) {
        try {
            categoryImportResult = await bulkImportCategories(categoriesFile);
        } catch (error) {
            categoryImportResult = {
                success: 0,
                errors: [{ row: 0, error: error instanceof Error ? error.message : 'Failed to import categories' }],
                importedCount: 0
            };
        }
    }

    // Import expenses
    const expenseText = await expenseFile.text();
    const expenseImportResult = await bulkImportExpenses(expenseText, defaultAccountId ? parseInt(defaultAccountId) : undefined);

    return {
        expenseImport: expenseImportResult,
        categoryImport: categoryImportResult
    };
}

// Export the parseCSV function for use in the UI
export async function parseCSVForUI(csvText: string): Promise<string[][]> {
    try {
        if (!csvText || typeof csvText !== 'string') {
            return [];
        }
        
        const result = parseCSV(csvText);
        return Array.isArray(result) ? result : [];
    } catch (error) {
        return [];
    }
}