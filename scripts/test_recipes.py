#!/usr/bin/env python3
"""Run allowlisted Markdown recipes against a disposable PostgreSQL instance."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

import recipe_cases

ROOT = Path(__file__).resolve().parents[1]
REFS = ROOT / 'skills/postgres-best-practices/references'
MAJORS = range(15, 20)


def manifest():
    entries = json.loads((ROOT / 'test/recipes.json').read_text())
    recipes = {}
    for entry in entries:
        name = entry['id']
        filename, anchor = entry['source'].split('#')
        marker = f'<!-- recipe: {anchor} -->'
        source = (REFS / filename).read_text()
        if name in recipes or name != anchor or source.count(marker) != 1:
            raise ValueError(f'invalid or duplicate recipe: {name}')
        match = re.match(r'\s*```\w+\n(.*?)\n```', source.split(marker)[1], re.S)
        if not match:
            raise ValueError(f'missing fenced source: {name}')
        if entry['kind'] not in {'positive', 'anti-pattern', 'fragment', 'template'}:
            raise ValueError(f'unknown recipe kind: {name}')
        if not entry['majors'] or set(entry['majors']) - set(MAJORS):
            raise ValueError(f'invalid version gate: {name}')
        for field in ('role', 'shape', 'transaction', 'prerequisites', 'outcome'):
            if not entry[field]:
                raise ValueError(f'{name} missing {field}')
        if not isinstance(entry['extensions'], list):
            raise ValueError(f'{name} missing extension requirements')
        if entry['kind'] == 'positive' and (not entry['verify'] or name not in recipe_cases.CASES):
            raise ValueError(f'{name} missing execution contract')
        recipes[name] = (entry, match[1])
    return recipes


def run(args, *, timeout=45, **kwargs):
    return subprocess.run(args, capture_output=True, text=True, timeout=timeout, **kwargs)


class Cluster:
    def __init__(self, container, port):
        self.container = container
        self.port = port

    def psql(self, user='postgres', database='mydb'):
        return ['docker', 'exec', '-i', '-e', 'PGAPPNAME', '-e', 'PGOPTIONS', self.container,
                'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose',
                '-h', '127.0.0.1', '-U', user, '-d', database]

    def sql(self, query, *, user='postgres', database='mydb', error=None, pgoptions=None):
        env = None if pgoptions is None else {**os.environ, 'PGOPTIONS': pgoptions}
        result = run(self.psql(user, database), input=query, env=env)
        if error:
            if not result.returncode or error not in result.stderr:
                raise RuntimeError(f'expected {error}: {result.stdout} {result.stderr}')
        elif result.returncode:
            raise RuntimeError(result.stderr)
        return result.stdout.strip()


def main():
    recipes = manifest()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--major', type=int, choices=MAJORS, default=18)
    parser.add_argument('--case', choices=recipes)
    parser.add_argument('--lint', action='store_true')
    args = parser.parse_args()
    if args.lint:
        print(f'{len(recipes)} recipe entries validated')
        return
    os.environ['PGOPTIONS'] = '-c statement_timeout=20000 -c lock_timeout=10000'
    os.environ['PGCONNECT_TIMEOUT'] = '3'
    cid = run(['docker', 'run', '--rm', '-d', '-p', '127.0.0.1::5432',
               '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', '-e', 'POSTGRES_DB=mydb',
               f'postgres:{args.major}', '-c', 'wal_level=logical'], check=True, timeout=240).stdout.strip()
    try:
        port = run(['docker', 'port', cid, '5432/tcp'], check=True).stdout.strip().rsplit(':', 1)[1]
        db = Cluster(cid, port)
        for _ in range(100):
            ready = run(db.psql(), input='SHOW server_version_num;')
            if not ready.returncode:
                break
            time.sleep(.25)
        else:
            raise RuntimeError('disposable server did not start: ' + ready.stderr)
        if int(ready.stdout) // 10000 != args.major:
            raise RuntimeError('unexpected server version ' + ready.stdout)
        print('PostgreSQL', ready.stdout.strip(), flush=True)
        for name, (entry, source) in recipes.items():
            if args.case and args.case != name:
                continue
            if entry['kind'] != 'positive' or args.major not in entry['majors']:
                print(f'NOT RUN {name} ({entry["kind"]}, PG{entry["majors"]})')
                if args.case:
                    sys.exit(2)
                continue
            recipe_cases.CASES[name](db, source)
            print('PASS', name, flush=True)
    finally:
        run(['docker', 'stop', '-t', '1', cid], check=True)


if __name__ == '__main__':
    main()
