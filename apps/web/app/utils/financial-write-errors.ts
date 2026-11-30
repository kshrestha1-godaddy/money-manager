const lockedMonthMessage = "This month is locked. Select it in the table and unlock it to make changes.";

export function financialWriteErrorMessage(error: unknown, fallback: string) {
    if (error instanceof Error && error.message.includes("FINANCIAL_MONTH_LOCKED")) {
        return lockedMonthMessage;
    }
    return fallback;
}
