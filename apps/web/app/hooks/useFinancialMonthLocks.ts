"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getFinancialMonthLocks, setFinancialMonthLock } from "../actions/financial-month-locks";
import type { TransactionType } from "../utils/formUtils";

export function useFinancialMonthLocks(
    type: TransactionType,
    month: string,
    getTransactionDay: (date: Date | string) => string,
) {
    const queryClient = useQueryClient();
    const queryKey = ["financial-month-locks", type];
    const [saving, setSaving] = useState(false);
    const [saveError, setSaveError] = useState<string>();
    const query = useQuery({
        queryKey,
        queryFn: () => getFinancialMonthLocks(type),
        refetchInterval: 30_000,
    });

    async function setLocked(locked: boolean, password?: string) {
        setSaving(true);
        setSaveError(undefined);
        try {
            await queryClient.cancelQueries({ queryKey });
            const result = await setFinancialMonthLock(type, month, locked, password);
            if (result.state) {
                queryClient.setQueryData(queryKey, result.state);
            } else {
                setSaveError(result.error);
            }
        } catch {
            setSaveError("Could not update the month lock. Please try again.");
        } finally {
            setSaving(false);
            void queryClient.invalidateQueries({ queryKey });
        }
    }

    function isLocked(period: string) {
        return !query.data || (query.data.overrides[period] ?? period !== query.data.currentMonth);
    }

    function isTransactionLocked(date: Date | string) {
        return isLocked(getTransactionDay(date).slice(0, 7));
    }

    return {
        locked: isLocked(month),
        isTransactionLocked,
        assertEditable: (date: Date | string) => {
            if (query.data && isTransactionLocked(date)) {
                throw new Error("This month is locked. Select it in the table and unlock it to make changes.");
            }
        },
        pending: query.isPending || saving,
        available: Boolean(query.data),
        error: saveError ?? (query.isError ? "Could not load month locks." : undefined),
        setLocked,
    };
}

export type FinancialMonthLockControls = ReturnType<typeof useFinancialMonthLocks>;
