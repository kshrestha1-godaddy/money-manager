CREATE TABLE "FinancialMonthLock" (
    "userId" INTEGER NOT NULL,
    "transactionType" TEXT NOT NULL CHECK ("transactionType" IN ('INCOME', 'EXPENSE')),
    "month" TEXT NOT NULL CHECK ("month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    "locked" BOOLEAN NOT NULL,
    CONSTRAINT "FinancialMonthLock_pkey" PRIMARY KEY ("userId", "transactionType", "month"),
    CONSTRAINT "FinancialMonthLock_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id")
        ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE FUNCTION financial_user_timezone(owner_id integer)
RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT COALESCE(NULLIF(btrim("timezone"), ''), 'UTC') FROM "User" WHERE id = owner_id
$$;

CREATE FUNCTION financial_current_month(owner_id integer)
RETURNS text
LANGUAGE sql VOLATILE AS $$
    SELECT to_char(clock_timestamp() AT TIME ZONE financial_user_timezone(owner_id), 'YYYY-MM')
$$;

CREATE FUNCTION assert_financial_month_unlocked(owner_id integer, kind text, transaction_date timestamp)
RETURNS void
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
    transaction_month text;
    override_locked boolean;
BEGIN
    -- Serialize writes with manual lock changes, including months without an override row.
    PERFORM pg_advisory_xact_lock_shared(1935048801, owner_id);

    transaction_month := to_char(
        (transaction_date AT TIME ZONE 'UTC') AT TIME ZONE financial_user_timezone(owner_id),
        'YYYY-MM'
    );

    SELECT "locked" INTO override_locked
    FROM "FinancialMonthLock"
    WHERE "userId" = owner_id AND "transactionType" = kind AND "month" = transaction_month;

    IF COALESCE(override_locked, transaction_month <> financial_current_month(owner_id)) THEN
        RAISE EXCEPTION 'FINANCIAL_MONTH_LOCKED: % %', kind, transaction_month
            USING ERRCODE = 'check_violation';
    END IF;
END;
$$;

CREATE FUNCTION enforce_financial_month_lock()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP <> 'INSERT' THEN
        PERFORM assert_financial_month_unlocked(OLD."userId", TG_ARGV[0], OLD."date");
    END IF;

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;

    IF TG_OP = 'INSERT' THEN
        PERFORM assert_financial_month_unlocked(NEW."userId", TG_ARGV[0], NEW."date");
    ELSIF (OLD."userId", OLD."date") IS DISTINCT FROM (NEW."userId", NEW."date") THEN
        PERFORM assert_financial_month_unlocked(NEW."userId", TG_ARGV[0], NEW."date");
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER income_financial_month_lock
BEFORE INSERT OR UPDATE OR DELETE ON "Income"
FOR EACH ROW EXECUTE FUNCTION enforce_financial_month_lock('INCOME');

CREATE TRIGGER expense_financial_month_lock
BEFORE INSERT OR UPDATE OR DELETE ON "Expense"
FOR EACH ROW EXECUTE FUNCTION enforce_financial_month_lock('EXPENSE');
