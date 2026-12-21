CREATE TABLE extra_products (
 id uuid PRIMARY KEY,
 department_id text NOT NULL REFERENCES departments(id),
 kind text NOT NULL CHECK(kind IN ('drink','hygiene','rental','storage','service','pass')),
 name text NOT NULL,
 price bigint NOT NULL CHECK(price>0),
 stock integer CHECK(stock>=0),
 active boolean NOT NULL,
 version bigint NOT NULL DEFAULT 1,
 CHECK ((stock IS NULL)=(kind IN ('service','pass')))
);
CREATE UNIQUE INDEX extra_names ON extra_products(department_id,lower(name));
CREATE TABLE extra_sales (
 id uuid PRIMARY KEY,
 product_id uuid NOT NULL REFERENCES extra_products(id),
 department_id text NOT NULL REFERENCES departments(id),
 shift_id uuid NOT NULL REFERENCES cash_shifts(id),
 sold_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 kind text NOT NULL, name text NOT NULL,
 quantity integer NOT NULL CHECK(quantity BETWEEN 1 AND 100),
 amount bigint NOT NULL CHECK(amount>0),
 tender text NOT NULL CHECK(tender IN ('cash','card')),
 returned_at timestamptz,
 request_key text UNIQUE NOT NULL,
 CHECK (returned_at IS NULL OR kind IN ('rental','storage'))
);
CREATE INDEX extra_by_shift ON extra_sales(shift_id);
CREATE INDEX extra_by_department ON extra_sales(department_id,sold_at DESC);
CREATE INDEX extra_by_time ON extra_sales(sold_at);
ALTER TABLE orders ADD COLUMN pass_id uuid REFERENCES extra_sales(id);
CREATE INDEX pass_orders ON orders(pass_id) WHERE pass_id IS NOT NULL;
