-- Only run on a disposable PostgreSQL instance.
CREATE SCHEMA bench;
CREATE TABLE bench.t_user(id bigint primary key, name text, gender text, birth_month date);
COMMENT ON COLUMN bench.t_user.name IS '姓名';
CREATE TABLE bench.t_order(id bigint primary key, user_id bigint references bench.t_user);
DO $$
BEGIN
  FOR i IN 1..10000 LOOP
    EXECUTE format('CREATE TABLE bench.item_%s (id integer)', lpad(i::text,5,'0'));
  END LOOP;
  EXECUTE 'CREATE TABLE bench.wide (' || (SELECT string_agg('c'||i||' int', ',') FROM generate_series(1,1000) i) || ')';
END $$;
ANALYZE;
