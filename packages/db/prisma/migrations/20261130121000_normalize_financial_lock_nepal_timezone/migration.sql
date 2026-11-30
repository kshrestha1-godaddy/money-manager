CREATE OR REPLACE FUNCTION financial_user_timezone(owner_id integer)
RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT CASE
        WHEN lower(btrim("timezone")) IN ('asia/katmandu', 'asia/kathmandu') THEN
            CASE WHEN EXISTS (
                SELECT 1 FROM pg_timezone_names WHERE name = 'Asia/Kathmandu'
            ) THEN 'Asia/Kathmandu' ELSE 'Asia/Katmandu' END
        ELSE COALESCE(NULLIF(btrim("timezone"), ''), 'UTC')
    END
    FROM "User"
    WHERE id = owner_id
$$;
