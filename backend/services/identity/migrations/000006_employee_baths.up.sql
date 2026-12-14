ALTER TABLE admins ADD COLUMN bath_ids integer[];
ALTER TABLE admins ADD CONSTRAINT admins_bath_scope_check CHECK (
    bath_ids IS NULL OR (
        role = 'admin' AND cardinality(bath_ids) <= 100
        AND 0 < ALL(bath_ids) AND array_position(bath_ids, NULL) IS NULL
    )
);
