"""Fixture setup and observable outcomes for the Markdown recipe manifest."""
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import time


def equal(actual, expected):
    if actual != expected:
        raise AssertionError(f'expected {expected!r}, got {actual!r}')


def purge(db, recipe):
    for shape in ('', 'PARTITION BY LIST (bucket)'):
        db.sql(f'CREATE TABLE events(bucket int, created_at timestamptz) {shape};')
        if shape:
            for bucket in (1, 2):
                db.sql(f'CREATE TABLE events_{bucket} PARTITION OF events FOR VALUES IN ({bucket});')
        db.sql("""INSERT INTO events VALUES (1, now()-interval '91 days'), (2, now()),
                   (1, now()-interval '92 days'), (2, now());""")
        db.sql(recipe)
        equal(db.sql('SELECT bucket FROM events ORDER BY bucket;'), '2\n2')
        db.sql('CALL purge_old_events(0);', error='positive batch required')
        db.sql('DROP TABLE events;')


def unique_email(db, recipe):
    db.sql('CREATE TABLE profiles(email text);')
    db.sql('CREATE INDEX profiles_email_unique ON profiles(email);')
    db.sql(recipe, error='Inspect existing')
    db.sql('DROP INDEX profiles_email_unique; INSERT INTO profiles VALUES (\'same\'),(\'same\');')
    db.sql(recipe, error='23505')
    equal(db.sql("SELECT indisvalid FROM pg_index WHERE indexrelid='profiles_email_unique'::regclass;"), 'f')
    db.sql(recipe, error='Inspect existing')
    db.sql("DROP INDEX profiles_email_unique; TRUNCATE profiles;")
    db.sql('CREATE UNIQUE INDEX CONCURRENTLY profiles_email_unique ON profiles(email);')
    db.sql(recipe)
    db.sql(recipe)
    equal(db.sql("""SELECT count(*), count(c.oid) FROM pg_index i
             LEFT JOIN pg_constraint c ON c.conindid=i.indexrelid AND c.contype='u'
             WHERE i.indrelid='profiles'::regclass;"""), '1|1')


def login(db):
    if db.sql("SELECT 1 FROM pg_roles WHERE rolname='app_login';") == '':
        db.sql('CREATE ROLE app_runtime NOLOGIN; CREATE ROLE app_login LOGIN; GRANT app_runtime TO app_login;')


def login_path(db, recipe):
    login(db)
    db.sql("CREATE SCHEMA app; CREATE TABLE app.path_probe(id int); GRANT USAGE ON SCHEMA app TO app_runtime;")
    db.sql(recipe)
    equal(db.sql("""SELECT session_user, current_setting('search_path'),
                        to_regclass('path_probe') = 'app.path_probe'::regclass;""",
                 user='app_login', pgoptions=''), 'app_login|pg_catalog, app, pg_temp|t')


def team_policy(db, recipe):
    login(db)
    db.sql("""CREATE ROLE app_migrator; GRANT CREATE ON DATABASE mydb TO app_migrator;
        ALTER SCHEMA public OWNER TO app_migrator;
        SET ROLE app_migrator;
        CREATE TABLE public.orders(team_id bigint);
        CREATE TABLE public.team_members(user_id bigint, team_id bigint);
        INSERT INTO public.orders VALUES (11),(22);
        INSERT INTO public.team_members VALUES (1,11),(2,22);
        GRANT SELECT, INSERT ON public.orders TO app_runtime;""")
    db.sql('SET ROLE app_migrator;\n' + recipe)
    prefix = "BEGIN; SET LOCAL app.current_user_id='1'; "
    equal(db.sql('SELECT count(*) FROM public.orders;', user='app_login'), '0')
    equal(db.sql(prefix + 'SELECT team_id FROM public.orders; COMMIT;', user='app_login'), '11')
    db.sql(prefix + 'INSERT INTO public.orders VALUES (11); COMMIT;', user='app_login')
    db.sql(prefix + 'INSERT INTO public.orders VALUES (22);', user='app_login', error='42501')
    db.sql('SELECT * FROM public.team_members;', user='app_login', error='42501')
    equal(db.sql('SELECT count(*) FROM public.orders;'), '3')


def message_union(db, recipe):
    db.sql("""CREATE TABLE messages(id int PRIMARY KEY, created_at int, sender_id int, recipient_id int);
           INSERT INTO messages SELECT i, i/9, NULLIF(i%3,0), NULLIF(i%4,0) FROM generate_series(1,100) i;""")
    for user in ('1', '2', 'NULL'):
        expected = db.sql(f"""SELECT * FROM messages WHERE sender_id={user} OR recipient_id={user}
                              ORDER BY created_at DESC, id DESC LIMIT 20;""")
        equal(db.sql('PREPARE msgs(int) AS ' + recipe + f'\nEXECUTE msgs({user});'), expected)


def duplicate_index(db, recipe):
    db.sql("""CREATE TABLE audit_idx(v int); CREATE INDEX plain_a ON audit_idx(v);
        CREATE INDEX plain_b ON audit_idx(v); CREATE UNIQUE INDEX distinct_v ON audit_idx(v);
        CREATE UNIQUE INDEX null_v ON audit_idx(v) NULLS NOT DISTINCT;""")
    db.sql('ALTER TABLE audit_idx ADD PRIMARY KEY (v);')
    rows = [r for r in db.sql(recipe).splitlines() if r.startswith('audit_idx|')]
    equal(len(rows), 2)
    plain = next(row for row in rows if 'plain_a' in row)
    owned = next(row for row in rows if 'audit_idx_pkey (constraint=audit_idx_pkey,' in row)
    equal('plain_b' in plain and 'distinct_v' not in plain, True)
    equal('distinct_v' in owned and 'plain_b' not in owned, True)
    equal(any('null_v' in row for row in rows), False)


def fk_index(db, recipe):
    db.sql("""CREATE TABLE parent_fk(id int PRIMARY KEY);
           CREATE TABLE child_fk(id int REFERENCES parent_fk, active bool);
           CREATE INDEX partial_fk ON child_fk(id) WHERE active;""")
    first = db.sql(recipe)
    equal('child_fk|' in first and 'partial_fk' in first, True)
    db.sql('CREATE INDEX full_fk ON child_fk(id);')
    equal('child_fk|' in db.sql(recipe), False)


def backfill(db, recipe):
    db.sql("""CREATE TABLE items(id bigint PRIMARY KEY, source_text text NOT NULL, normalized text);
        CREATE TABLE backfill_jobs(job text PRIMARY KEY, last_id bigint, high_id bigint);
        INSERT INTO items SELECT i, 'ABC', NULL FROM generate_series(1,501)i;
        INSERT INTO backfill_jobs VALUES ('normalize',0,501);""")
    db.sql(recipe)
    equal(db.sql('SELECT last_id FROM backfill_jobs;'), '500')
    db.sql("UPDATE items SET source_text='Current', normalized='current' WHERE id=501;")
    db.sql("INSERT INTO items VALUES (502,'Beyond','beyond');")
    db.sql(recipe)
    db.sql(recipe)
    equal(db.sql('SELECT last_id FROM backfill_jobs;'), '501')
    equal(db.sql('SELECT count(*) FROM items WHERE normalized IS DISTINCT FROM lower(source_text);'), '0')


def contested(db, insert, recipe):
    with subprocess.Popen(db.psql(), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, text=True) as owner:
        owner.stdin.write('BEGIN; ' + insert + "\n\\echo held\n")
        owner.stdin.flush()
        equal(owner.stdout.readline().strip(), 'held')
        with subprocess.Popen(db.psql(), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              env={**os.environ, 'PGAPPNAME': 'recipe-contender'}, text=True) as contender:
            try:
                contender.stdin.write(recipe + '\n')
                contender.stdin.close()
                contender.stdin = None
                deadline = time.monotonic() + 8
                while time.monotonic() < deadline:
                    if db.sql("""SELECT 1 FROM pg_stat_activity WHERE application_name='recipe-contender'
                                 AND wait_event_type='Lock';""") == '1':
                        break
                    if contender.poll() is not None:
                        raise RuntimeError(contender.stderr.read())
                    time.sleep(.03)
                else:
                    raise RuntimeError('competing statement never reached lock wait')
                owner.stdin.write('COMMIT;\n')
                owner.stdin.close()
                owner.wait(timeout=5)
                stdout, stderr = contender.communicate(timeout=8)
                return contender.returncode, stdout.strip(), stderr
            finally:
                if owner.poll() is None:
                    owner.kill()
                if contender.poll() is None:
                    contender.kill()


def lookup_race(db, recipe):
    db.sql('CREATE TABLE tags(id int GENERATED ALWAYS AS IDENTITY, slug text UNIQUE, label text);')
    code, rows, err = contested(db, "INSERT INTO tags(slug,label) VALUES ('postgres','winner');", recipe)
    equal((code, rows, err), (0, '', ''))
    equal(db.sql(recipe), '1')


def merge_race(db, recipe):
    db.sql("""CREATE TABLE inventory(sku int PRIMARY KEY, qty int);
           CREATE TABLE staging_inventory(sku int, qty int); INSERT INTO staging_inventory VALUES(1,8);""")
    code, _, err = contested(db, 'INSERT INTO inventory VALUES(1,2);', recipe)
    equal(bool(code) and '23505' in err, True)
    equal(db.sql('SELECT * FROM inventory;'), '1|2')


def goose_history(db, recipe):
    with tempfile.TemporaryDirectory() as tmp:
        dsn = f'postgres://postgres@127.0.0.1:{db.port}/mydb?sslmode=disable'
        cmd = ['goose', '-dir', tmp, 'postgres', dsn, 'up']
        def up(error=None):
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
            if error:
                equal(bool(res.returncode) and error in res.stderr + res.stdout, True)
            elif res.returncode:
                raise RuntimeError(res.stderr)
        def applied(n):
            return db.sql(f'SELECT count(*) FROM goose_db_version WHERE version_id={n} AND is_applied;')
        Path(tmp, '001_atomic.sql').write_text('-- +goose Up\nCREATE TABLE invoices(status text);\nSELECT * FROM ready_one;\n')
        up('ready_one')
        equal(db.sql("SELECT to_regclass('invoices') IS NULL;"), 't')
        equal(applied(1), '0')
        db.sql('CREATE TABLE ready_one(id int);')
        up()
        equal(applied(1), '1')
        Path(tmp, '002_online.sql').write_text(recipe + '\nSELECT * FROM ready_two;\n')
        up('ready_two')
        equal(applied(2), '0')
        equal(db.sql("""SELECT indisready, indisvalid, pg_get_indexdef(indexrelid) FROM pg_index
                     WHERE indexrelid='invoices_status_idx'::regclass;"""),
              't|t|CREATE INDEX invoices_status_idx ON public.invoices USING btree (status)')
        db.sql('DROP INDEX CONCURRENTLY invoices_status_idx;\nCREATE TABLE ready_two(id int);')
        up()
        up()
        equal(applied(2), '1')


def selective_restore(db, recipe):
    db.sql("""CREATE SCHEMA billing; CREATE SCHEMA sandbox;
           CREATE TABLE billing.invoices(id int); CREATE TABLE sandbox.invoices(id int);
           INSERT INTO billing.invoices VALUES(7); INSERT INTO sandbox.invoices VALUES(9);""")
    db.sql('CREATE DATABASE rehearsal;')
    db.sql('CREATE SCHEMA billing;', database='rehearsal')
    base = ['docker', 'exec', '-e', 'PGUSER=postgres', '-w', '/tmp', db.container]
    subprocess.run(base + ['pg_dump', '-Fc', '-f', 'backup.dump', 'mydb'], check=True, timeout=30)
    subprocess.run(base + shlex.split(recipe), check=True, timeout=30)
    equal(db.sql("SELECT id, to_regclass('sandbox.invoices') IS NULL FROM billing.invoices;",
                 database='rehearsal'), '7|t')


def slot_readiness(db, recipe):
    equal(db.sql("PREPARE readiness(text[]) AS " + recipe +
                 "\nEXECUTE readiness(ARRAY['expected_but_absent']);"), 'expected_but_absent')


def sequence_handoff(db, recipe):
    db.sql('CREATE DATABASE seq_target;')
    for target in ('mydb', 'seq_target'):
        db.sql('CREATE SEQUENCE orders_id_seq INCREMENT BY -2 MINVALUE 1 MAXVALUE 2000 START 1999;',
               database=target)
    for expected in ('1999', '1997'):
        generated = db.sql(recipe)
        db.sql(generated, database='seq_target')
        equal(db.sql("SELECT nextval('orders_id_seq');", database='seq_target'), expected)
        equal(db.sql("SELECT nextval('orders_id_seq');"), expected)


def snapshot_handoff(db, recipe):
    db.sql('CREATE DATABASE seed_target;')
    db.sql("""CREATE TABLE seed_orders(id int PRIMARY KEY, value text);
        INSERT INTO seed_orders VALUES (1,'initial'),(2,'removed');
        CREATE PUBLICATION seed_pub FOR TABLE seed_orders;""")
    docker = ['docker', 'exec', '-e', 'PGUSER=postgres', '-w', '/tmp', db.container]
    replication = db.psql(database='dbname=mydb replication=database')
    with subprocess.Popen(replication, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, text=True) as export:
        try:
            export.stdin.write(recipe + '\n')
            export.stdin.flush()
            fields = export.stdout.readline().strip().split('|')
            if len(fields) != 4 or fields[0] != 'seedslot' or not fields[2]:
                raise RuntimeError('could not export slot snapshot: ' + repr(fields))
            db.sql("UPDATE seed_orders SET value='retained' WHERE id=1; DELETE FROM seed_orders WHERE id=2;")
            subprocess.run(docker + ['pg_dump', '--table=seed_orders', '--snapshot=' + fields[2],
                                     '-Fc', '-f', 'seed.dump', 'mydb'], check=True, timeout=20)
        finally:
            export.stdin.close()
            export.wait(timeout=8)
    subprocess.run(docker + ['pg_restore', '-d', 'seed_target', 'seed.dump'], check=True, timeout=20)
    equal(db.sql('SELECT * FROM seed_orders ORDER BY id;', database='seed_target'), '1|initial\n2|removed')
    db.sql("""CREATE SUBSCRIPTION seed_sub CONNECTION 'host=127.0.0.1 dbname=mydb user=postgres'
           PUBLICATION seed_pub WITH (slot_name='seedslot',create_slot=false,copy_data=false);""",
           database='seed_target')
    db.sql("INSERT INTO seed_orders VALUES (3,'barrier');")
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        if db.sql('SELECT count(*) FROM seed_orders WHERE id=3;', database='seed_target') == '1':
            break
        time.sleep(.05)
    expected = db.sql('SELECT * FROM seed_orders ORDER BY id;')
    equal(expected, '1|retained\n3|barrier')
    equal(db.sql('SELECT * FROM seed_orders ORDER BY id;', database='seed_target'), expected)


def login_timeouts(db, recipe):
    login(db)
    db.sql("""CREATE ROLE deploy_login LOGIN; CREATE ROLE analytics_login LOGIN;
        ALTER ROLE deploy_login SET statement_timeout = '9s';""")
    db.sql(recipe)
    query = """SELECT session_user, current_database(), current_setting('statement_timeout'),
        current_setting('lock_timeout'), current_setting('idle_in_transaction_session_timeout'),
        current_setting('idle_session_timeout');"""
    for user, settings in [('app_login', '15s|3s|30s|0'), ('deploy_login', '0|2s|5min|0'),
                           ('analytics_login', '0|0|0|30min')]:
        equal(db.sql(query, user=user, pgoptions=''), f'{user}|mydb|{settings}')
        control = '9s|0|0|0' if user == 'deploy_login' else '0|0|0|0'
        equal(db.sql(query, user=user, database='postgres', pgoptions=''), f'{user}|postgres|{control}')


def runtime_transaction_timeout(db, recipe):
    login(db)
    db.sql(recipe)
    equal(db.sql('SHOW transaction_timeout;', user='app_login', pgoptions=''), '1min')


def validate_fk(db, recipe):
    name = 'validation_target'
    db.sql('CREATE DATABASE ' + name)
    db.sql("""CREATE TABLE customers(id int PRIMARY KEY); CREATE TABLE orders(customer_id int);
        ALTER TABLE orders ADD CONSTRAINT orders_customer_fk FOREIGN KEY(customer_id)
        REFERENCES customers(id) NOT VALID;""", database=name)
    state = "SELECT convalidated FROM pg_constraint WHERE conname='orders_customer_fk';"
    with subprocess.Popen(db.psql(database=name), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, text=True) as holder:
        try:
            holder.stdin.write('BEGIN; LOCK orders IN SHARE UPDATE EXCLUSIVE MODE;\n\\echo locked\n')
            holder.stdin.flush()
            equal(holder.stdout.readline().strip(), 'locked')
            db.sql(recipe, database=name, error='55P03', pgoptions='')
        finally:
            holder.communicate('ROLLBACK;\n', timeout=5)
    equal(db.sql(state, database=name), 'f')
    db.sql(recipe, database=name, pgoptions='')
    equal(db.sql(state, database=name), 't')


def detach(db, recipe, with_default):
    name = 'detach_default' if with_default else 'detach_concurrent'
    db.sql('CREATE DATABASE ' + name)
    db.sql("""CREATE TABLE events(id int) PARTITION BY LIST(id);
        CREATE TABLE events_2026_03 PARTITION OF events FOR VALUES IN (1);
        INSERT INTO events VALUES (1);""", database=name)
    if with_default:
        db.sql('CREATE TABLE remainder PARTITION OF events DEFAULT;', database=name)
    db.sql(recipe, database=name, pgoptions='')
    equal(db.sql("""SELECT EXISTS(SELECT FROM pg_inherits WHERE inhrelid='events_2026_03'::regclass),
        (SELECT count(*) FROM events_2026_03), (SELECT count(*) FROM events);""", database=name), 'f|1|0')


def detach_concurrent(db, recipe):
    detach(db, recipe, False)


def detach_with_default(db, recipe):
    detach(db, recipe, True)


def restore_fk_integrity(db, recipe):
    db.sql('CREATE DATABASE fk_source;')
    db.sql('CREATE DATABASE fk_target;')
    db.sql("""CREATE SCHEMA billing; CREATE TABLE billing.invoices(customer_id int);
        INSERT INTO billing.invoices VALUES (1),(NULL),(2);""", database='fk_source')
    db.sql("""CREATE SCHEMA billing; CREATE TABLE billing.customers(id int PRIMARY KEY);
        CREATE TABLE billing.invoices(customer_id int REFERENCES billing.customers);
        INSERT INTO billing.customers VALUES (1);""", database='fk_target')
    base = ['docker', 'exec', '-e', 'PGUSER=postgres', '-w', '/tmp', db.container]
    subprocess.run(base + ['pg_dump', '-Fc', '-a', '-t', 'billing.invoices', '-f', 'fk.dump', 'fk_source'],
                   check=True, timeout=20)
    subprocess.run(base + ['pg_restore', '--exit-on-error', '--disable-triggers', '--data-only',
                           '-d', 'fk_target', 'fk.dump'], check=True, timeout=20)
    equal(db.sql("SELECT convalidated FROM pg_constraint WHERE conrelid='billing.invoices'::regclass AND contype='f';",
                 database='fk_target'), 't')
    db.sql(recipe, database='fk_target', error='23503')
    db.sql('INSERT INTO billing.customers VALUES(2);', database='fk_target')
    db.sql(recipe, database='fk_target')


CASES = {fn.__name__.replace('_', '-'): fn for fn in (
    purge, unique_email, login_path, team_policy, message_union, duplicate_index,
    fk_index, backfill, lookup_race, merge_race, goose_history, selective_restore,
    slot_readiness, sequence_handoff, snapshot_handoff, login_timeouts, runtime_transaction_timeout,
    validate_fk, detach_concurrent, detach_with_default, restore_fk_integrity
)}
