#!/usr/bin/env python3
"""Structural lint for skill packaging, links, byte/line limits and SQL fence patterns."""
import json
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SKILL_DIR = ROOT / 'skills' / 'postgres-best-practices'
REFS_DIR = SKILL_DIR / 'references'
MAX_LINES = 1000
CHECK_EXTS = {'.py', '.sh', '.mjs', '.js', '.ts', '.md', '.go', '.sql'}
SKIP_DIRS = {'.git', 'node_modules', '__pycache__', '.pytest_cache'}
SQL_FENCE_RE = re.compile(r'```sql\n(.*?)```', re.S)
GROUP_ROLE_DEFAULT_RE = re.compile(
    r'\bALTER\s+ROLE\s+"?(?:app_runtime|app_migrator|app_readonly|analytics_ro)"?'
    r'\s+(?:IN\s+DATABASE\s+(?:"[^"]+"|[\w$]+)\s+)?SET\b', re.I,
)
REF_LINK_RE = re.compile(r'\b((?:references/)?[a-z0-9-]+\.md)\b')


def check_file_lengths():
    errors = []
    for path in sorted(ROOT.rglob('*')):
        if not path.is_file() or path.suffix not in CHECK_EXTS:
            continue
        if any(part in SKIP_DIRS for part in path.relative_to(ROOT).parts):
            continue
        lines = sum(1 for _ in path.open('rb'))
        if lines > MAX_LINES:
            errors.append(f'LINE LIMIT ({lines} > {MAX_LINES}): {path.relative_to(ROOT)}')
    return errors


def check_skill_and_references():
    errors = []
    skill_md = SKILL_DIR / 'SKILL.md'
    if not skill_md.is_file():
        return [f'MISSING: {skill_md.relative_to(ROOT)}']
    if not REFS_DIR.is_dir():
        return [f'MISSING: {REFS_DIR.relative_to(ROOT)}']

    text = skill_md.read_text(encoding='utf-8').lstrip('\ufeff')
    fm_match = re.match(r'^---[ \t]*\n(.*?)\n---', text, re.S)
    if not fm_match:
        errors.append('SKILL.md missing YAML frontmatter')
        fm = ''
    else:
        fm = fm_match.group(1)
        if len(text[fm_match.end():].encode('utf-8')) > 24000:
            errors.append('SKILL.md body exceeds the 24000-byte preload budget')
        if not re.search(r'^name:\s*postgres-best-practices\s*$', fm, re.M):
            errors.append('SKILL.md frontmatter must set name: postgres-best-practices')
        if not re.search(r'^description:\s*\S+', fm, re.M):
            errors.append('SKILL.md frontmatter missing description')
        if not re.search(r'^\s*version:\s*["\']?\d+\.\d+\.\d+["\']?\s*$', fm, re.M):
            errors.append('SKILL.md frontmatter missing semver metadata.version')

    if 'raw.githubusercontent.com' in text:
        errors.append('SKILL.md must use relative references/... links, not raw.githubusercontent.com')

    actual_refs = sorted(p.name for p in REFS_DIR.glob('*.md'))
    indexed = sorted(set(re.findall(r'references/([a-z0-9-]+\.md)', text)))

    catalog = REFS_DIR / 'reference-index.md'
    if catalog.is_file():
        indexed = set(indexed) | set(REF_LINK_RE.findall(catalog.read_text()))

    for missing in sorted(set(actual_refs) - set(indexed)):
        errors.append(f'UNINDEXED REFERENCE: references/{missing} not indexed')
    for broken in sorted(set(indexed) - set(actual_refs)):
        errors.append(f'BROKEN SKILL.md LINK: references/{broken} does not exist')

    actual_set = set(actual_refs)
    for ref_file in sorted(REFS_DIR.glob('*.md')):
        ref_text = ref_file.read_text(encoding='utf-8')
        if 'raw.githubusercontent.com' in ref_text:
            errors.append(f'RAW GITHUB LINK in {ref_file.relative_to(ROOT)}')
        for match in REF_LINK_RE.findall(ref_text):
            target = match.removeprefix('references/')
            if target in {'skill.md', 'readme.md'}:
                continue
            if target not in actual_set:
                errors.append(f'BROKEN CROSS-LINK in {ref_file.name}: {match}')
        errors.extend(check_sql_contract(ref_file, ref_text))

    errors.extend(check_sql_contract(skill_md, text))
    return errors


def strip_sql_comments(sql):
    out = []
    for line in sql.splitlines():
        out.append(re.sub(r'--.*$', '', line))
    return '\n'.join(out)


def check_sql_contract(path, text):
    errors = []
    rel = path.relative_to(ROOT)
    for match in GROUP_ROLE_DEFAULT_RE.finditer(text):
        line = text.count('\n', 0, match.start()) + 1
        errors.append(f'SQL CONTRACT ({rel}:{line}): set session defaults on the connecting LOGIN role')
    for idx, raw_block in enumerate(SQL_FENCE_RE.findall(text), 1):
        code = strip_sql_comments(raw_block)
        # Check SET LOCAL is inside BEGIN..COMMIT or DO $$ (ignore "Incorrect" anti-pattern blocks? No, even safe blocks)
        if re.search(r'\bSET\s+LOCAL\b', code, re.I):
            has_tx = bool(re.search(r'\bBEGIN\b|\bDO\s+\$', code, re.I))
            if not has_tx:
                errors.append(f'SQL CONTRACT ({rel} block #{idx}): SET LOCAL outside BEGIN..COMMIT or DO $$')
        # Check CONCURRENTLY is never inside BEGIN..COMMIT
        if re.search(r'\bCONCURRENTLY\b', code, re.I):
            for tx in re.finditer(r'\bBEGIN\b(.*?)(?:\bCOMMIT\b|\bROLLBACK\b|$)', code, re.S | re.I):
                if re.search(r'\bCONCURRENTLY\b', tx.group(1), re.I):
                    errors.append(f'SQL CONTRACT ({rel} block #{idx}): CONCURRENTLY inside transaction block')
    return errors


def check_packaging_and_assets():
    errors = []
    banner = ROOT / 'assets' / 'banner.svg'
    if not banner.is_file():
        errors.append('MISSING: assets/banner.svg')

    readme = ROOT / 'README.md'
    if not readme.is_file():
        errors.append('MISSING: README.md')
    else:
        first_line = readme.read_text(encoding='utf-8').lstrip().splitlines()[0] if readme.read_text(encoding='utf-8').strip() else ''
        if first_line.startswith('# '):
            errors.append('README.md should start with SVG banner, not a top-level # title')

    pkg_path = ROOT / 'package.json'
    if not pkg_path.is_file():
        errors.append('MISSING: package.json')
    else:
        try:
            pkg = json.loads(pkg_path.read_text(encoding='utf-8'))
            bins = pkg.get('bin')
            if not isinstance(bins, dict) or not bins:
                errors.append('package.json missing bin map')
            else:
                for bin_name, rel in bins.items():
                    target = ROOT / rel
                    if not target.is_file():
                        errors.append(f'package.json bin "{bin_name}" missing: {rel}')
                    elif not os.access(target, os.X_OK):
                        errors.append(f'package.json bin "{bin_name}" not executable: {rel}')
        except json.JSONDecodeError as exc:
            errors.append(f'INVALID JSON in package.json: {exc}')

    cfg_path = ROOT / 'skills.sh.json'
    if not cfg_path.is_file():
        errors.append('MISSING: skills.sh.json')
    else:
        try:
            cfg = json.loads(cfg_path.read_text(encoding='utf-8'))
            groupings = cfg.get('groupings', [])
            if not groupings or not all(isinstance(g.get('title'), str) and g['title'] for g in groupings):
                errors.append('skills.sh.json groupings must each declare a non-empty "title"')
            skills_listed = [s for g in groupings for s in g.get('skills', [])]
            if skills_listed != ['postgres-best-practices']:
                errors.append(f'skills.sh.json must list ["postgres-best-practices"], got {skills_listed}')
        except json.JSONDecodeError as exc:
            errors.append(f'INVALID JSON in skills.sh.json: {exc}')
    return errors


def main():
    errors = (
        check_file_lengths()
        + check_skill_and_references()
        + check_packaging_and_assets()
    )
    if errors:
        for err in errors:
            print(err, file=sys.stderr)
        return 1
    ref_count = len(list(REFS_DIR.glob('*.md')))
    print(f'check_skill: OK ({ref_count} references, structural SQL lint, file lengths, CLI, skills.sh.json, banner)')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
