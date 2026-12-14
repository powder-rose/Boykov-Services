"""Offline replacement of the production contracts library without a backup."""
from argparse import ArgumentParser
from contextlib import closing
import json
from pathlib import Path
import re
import shutil
import sqlite3

from .template_documents import FILES, MAX_FILE, TemplateDocuments, TemplateError, pack
from .template_library import ROOT, TemplateLibrary, contracts_data_directory


def prepare_replacements(library, source):
    documents = TemplateDocuments(
        originals={key: pack(files) for key, files in library.documents.originals.items()},
        use_cleanup_sout=True,
    )
    replacements = {}
    for key in FILES:
        paths = [source / f'{key}{suffix}' for suffix in ('.docx', '.docm')]
        files = [path for path in paths if path.is_file() and not path.is_symlink()]
        if len(files) != 1:
            raise TemplateError(f'{key}: нужен ровно один файл .docx или .docm')
        path = files[0]
        try:
            with path.open('rb') as file:
                prepared = documents.prepare(key, file.read(MAX_FILE + 1), path.suffix)
            problems = documents.inspect(key, prepared)['problems']
            if problems:
                raise TemplateError('; '.join(problems))
        except TemplateError as error:
            raise TemplateError(f'{key}: {error}') from error
        replacements[key] = prepared
    return replacements


def compact(db):
    db.execute('VACUUM')
    if db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0]:
        raise RuntimeError('SQLITE_CHECKPOINT_BUSY')


def replace_catalog(library, replacements):
    if set(replacements) != set(library.catalog):
        raise TemplateError('Нужны все шесть шаблонов.')
    with library.connection() as db:
        db.execute('PRAGMA secure_delete=ON')
        with db:
            db.execute('BEGIN IMMEDIATE')
            for key, content in replacements.items():
                version = db.execute(
                    'SELECT MAX(version)+1 FROM template_versions WHERE template_id=?', (key,)
                ).fetchone()[0]
                library._insert(db, key, version, content, None, 'Администратор',
                                'upload', 'Чистая загрузка библиотеки')
                db.execute('UPDATE template_active SET version=? WHERE template_id=?', (version, key))
            db.execute('DELETE FROM template_drafts')
            db.execute('''DELETE FROM template_versions WHERE NOT EXISTS (
                SELECT 1 FROM template_active
                WHERE template_active.template_id=template_versions.template_id
                AND template_active.version=template_versions.version
            )''')
        compact(db)


def managed_output_directories(directory):
    names = {'files', 'uploads', 'docs', 'usersdocs'}
    paths = [path for path in directory.iterdir()
             if path.name in names or re.fullmatch(r'template-[a-z0-9_]{8}', path.name)]
    if any(path.is_symlink() or not path.is_dir() for path in paths):
        raise RuntimeError('UNEXPECTED_CONTRACT_OUTPUT_PATH')
    return paths


def open_database(path):
    if not path.is_file() or path.is_symlink():
        raise RuntimeError(f'EXPECTED_DATABASE_MISSING: {path.name}')
    return closing(sqlite3.connect(path.as_uri() + '?mode=rw', uri=True, timeout=15))


def wipe_table(db, statement, *, vacuum=False):
    db.execute('PRAGMA secure_delete=ON')
    with db:
        db.execute(statement)
    if vacuum:
        compact(db)
    elif db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0]:
        raise RuntimeError('SQLITE_CHECKPOINT_BUSY')


def verify_reset(library, replacements=None):
    with library.connection() as templates, open_database(library.directory / 'jobs.sqlite') as jobs:
        if (templates.execute('SELECT COUNT(*) FROM template_drafts').fetchone()[0]
                or jobs.execute('SELECT COUNT(*) FROM jobs').fetchone()[0]):
            raise RuntimeError('CONTRACT_HISTORY_NOT_EMPTY')
    for item in library.list():
        if item['versions'] != 1:
            raise RuntimeError('TEMPLATE_HISTORY_NOT_EMPTY')
        metadata, content = library.snapshot(item['id'])
        if replacements is not None and content != replacements[item['id']]:
            raise RuntimeError('TEMPLATE_CONTENT_CHANGED')
        print(f'TEMPLATE={item["id"]} VERSION={metadata["version"]} SHA256={metadata["sha256"]}')


def reset_documents(library, replacements, apply):
    directory = library.directory
    outputs = managed_output_directories(directory)
    with open_database(directory / 'jobs.sqlite') as jobs, open_database(directory.parent / 'platform.sqlite') as platform:
        busy = jobs.execute("SELECT COUNT(*) FROM jobs WHERE status IN ('queued','running')").fetchone()[0]
        count = jobs.execute('SELECT COUNT(*) FROM jobs').fetchone()[0]
        platform.execute('SELECT 1 FROM workspace_document_owners LIMIT 1')
        if not apply:
            print(f'TEMPLATES_VALIDATED={len(replacements)} DOCUMENT_JOBS={count} ACTIVE_JOBS={busy}')
            return
        if busy:
            raise RuntimeError('DOCUMENT_QUEUE_BUSY')
        replace_catalog(library, replacements)
        wipe_table(jobs, 'DELETE FROM jobs', vacuum=True)
        wipe_table(platform, 'DELETE FROM workspace_document_owners')
    for path in outputs:
        shutil.rmtree(path)
    reopened = TemplateLibrary(directory, ROOT / 'worker/vendor/core',
                               library.catalog.values(), allow_initialize=False)
    verify_reset(reopened, replacements)


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=['check', 'apply', 'verify'])
    parser.add_argument('source', type=Path, nargs='?')
    args = parser.parse_args()
    directory = contracts_data_directory()
    if directory != Path('/app/data/contracts'):
        raise SystemExit('UNEXPECTED_CONTRACT_DATA_PATH')
    catalog = json.loads((ROOT / 'shared/templates.json').read_text(encoding='utf-8'))
    library = TemplateLibrary(directory, ROOT / 'worker/vendor/core', catalog, allow_initialize=False)
    try:
        if args.mode == 'verify':
            verify_reset(library)
        else:
            if not args.source or not args.source.is_dir():
                raise SystemExit('REPLACEMENT_DIRECTORY_MISSING')
            replacements = prepare_replacements(library, args.source)
            reset_documents(library, replacements, args.mode == 'apply')
    except (TemplateError, RuntimeError) as error:
        raise SystemExit(str(error)) from error


if __name__ == '__main__':
    main()
