import io
import json
from pathlib import Path
import sqlite3
from contextlib import closing
from tempfile import TemporaryDirectory
import unittest
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4
from zipfile import ZipFile

from docx import Document
from lxml import etree

from worker.template_documents import (DOC, DOC_RELS, CONTENT, CT, REL, NS, FILES, W, TemplateError,
    TemplateDocuments, unpack, pack, xml, text, service_tables, macro_parts,
    check_package, serialize)
from worker.template_library import TemplateLibrary, TemplateConflict
from worker.reset_contract_templates import prepare_replacements, reset_documents

ROOT = Path(__file__).resolve().parents[2]
CATALOG = json.loads((ROOT / 'shared/templates.json').read_text(encoding='utf-8'))
ORIGINALS = ROOT / 'worker/vendor/core'
OWNER = str(uuid4())


class TemplateLibraryTests(unittest.TestCase):
    def setUp(self):
        self.workspace = TemporaryDirectory(prefix='boykov-template-test-')
        self.addCleanup(self.workspace.cleanup)
        self.directory = Path(self.workspace.name)
        self.library = TemplateLibrary(self.directory, ORIGINALS, CATALOG)

    def test_roundtrip_all_six_preserves_content_and_trusted_macros(self):
        for key in FILES:
            with self.subTest(key=key):
                meta, raw = self.library.snapshot(key)
                self.assertEqual(meta['version'], 1)
                clean = self.library.documents.clean(key, raw)
                clean_files = unpack(clean)
                self.assertFalse(macro_parts(clean_files))
                self.assertFalse(service_tables(xml(clean_files[DOC])))
                Document(io.BytesIO(clean))
                for suffix, uploaded in [('.docx', clean), ('.docm', raw)]:
                    prepared = self.library.documents.prepare(key, uploaded, suffix)
                    output = unpack(prepared)
                    self.assertEqual(macro_parts(output), macro_parts(unpack(raw)))
                    check_package(output, trusted=macro_parts(output))
                    self.assertFalse(self.library.documents.inspect(key, prepared)['problems'])
                    root = xml(output[DOC])
                    self.assertEqual(1, len(root.xpath('.//w:control[@w:name="CommandButton1"]', namespaces=NS)))
                    self.assertIs(root.find(W+'body').find(W+'tbl'), service_tables(root)[0])
                    new_clean = unpack(self.library.documents.clean(key, prepared))
                    for name in clean_files:
                        if name.startswith('word/') and name not in (DOC, 'word/_rels/document.xml.rels'):
                            self.assertEqual(clean_files[name], new_clean[name], name)
                    self.assertEqual(text(xml(clean_files[DOC])), text(xml(new_clean[DOC])))

    def test_publish_edit_uses_persistent_version_and_restores_without_overwrite(self):
        key = 'specons'
        first, original = self.library.snapshot(key)
        data = self.library.editor(key, OWNER)
        block = next(b for b in data['blocks'] if b['editable'] and len(b['text']) > 150 and 'autozamena' not in b['text'])
        change = [(block['id'], block['text'] + ' Уточнённое условие договора.')]
        result = self.library.publish(key, 1, OWNER, 'Анна', 'Правка условия', change)
        self.assertEqual(result['active']['version'], 2)
        second, updated = self.library.snapshot(key)
        self.assertEqual(second['author'], 'Анна')
        self.assertEqual(second['source'], 'edit')
        self.assertIn('Уточнённое условие договора.', text(xml(unpack(updated)[DOC])))
        for name, content in unpack(original).items():
            if name != DOC:
                self.assertEqual(content, unpack(updated)[name])
        before = xml(unpack(original)[DOC])
        after = xml(unpack(updated)[DOC])
        self.assertEqual([etree.tostring(p) for p in before.xpath('.//w:pPr|.//w:rPr', namespaces=NS)],
                         [etree.tostring(p) for p in after.xpath('.//w:pPr|.//w:rPr', namespaces=NS)])
        with self.assertRaises(TemplateConflict):
            self.library.publish(key, 1, OWNER, 'Анна', '', change)
        # The original image files are not even present after this restart.
        restarted = TemplateLibrary(self.directory, self.directory / 'missing-bundled-files', CATALOG,
                                    allow_initialize=False)
        self.assertEqual(restarted.snapshot(key), (second, updated))
        self.assertEqual(restarted.snapshot(key, 1), (first, original))
        self.assertEqual(restarted.restore(key, 2, 1, OWNER, 'Анна')['active']['version'], 3)
        self.assertEqual(restarted.snapshot(key)[1], original)
        self.assertEqual([r['version'] for r in restarted.history(key)['versions']], [3, 2, 1])

    def test_upload_is_draft_until_required_fields_are_connected(self):
        key = 'specons'
        doc = Document()
        doc.add_paragraph('Новый договор на оказание услуг.')
        raw = io.BytesIO()
        doc.save(raw)
        uploaded = self.library.upload(key, 1, OWNER, 'новый.docx', raw.getvalue())
        self.assertTrue(uploaded['problems'])
        self.assertEqual(self.library.active_version(key), 1)
        self.assertIsNone(self.library.editor(key, str(uuid4()))['draft'])
        draft_id = uploaded['draft']['id']
        with self.assertRaises(TemplateError):
            self.library.publish(key, 1, OWNER, 'Анна', '', [], draft_id)
        with self.assertRaises(TemplateConflict):
            self.library.publish(key, 1, str(uuid4()), 'Другой', '', [], draft_id)
        block = uploaded['blocks'][0]
        fields = ' '.join(field['key'] for field in uploaded['fields'] if field['required'])
        self.assertEqual(self.library.publish(key, 1, OWNER, 'Анна', 'Новый договор',
            [(block['id'], block['text'] + ' ' + fields)], draft_id)['active']['version'], 2)
        self.assertIsNone(self.library.editor(key, OWNER)['draft'])
        self.assertFalse(self.library.documents.inspect(key, self.library.snapshot(key)[1])['problems'])
        self.assertEqual(self.library.history(key)['versions'][0]['source'], 'upload')

    def test_legacy_docm_upload_replaces_active_parts_for_each_template(self):
        for key in FILES:
            with self.subTest(key=key):
                _, raw = self.library.snapshot(key)
                trusted = unpack(raw)
                clean = unpack(self.library.documents.clean(key, raw))
                legacy = trusted.copy()
                # Inert binary fixtures: the importer must discard the bytes,
                # not parse or run any uploaded VBA or control binary.
                for name in macro_parts(legacy):
                    if name.endswith('.bin'):
                        legacy[name] = b'replaced legacy component'
                signature = 'word/vbaProjectSignature.bin'
                legacy[signature] = b'old signature fixture'
                content = xml(legacy[CONTENT])
                etree.SubElement(content, CT + 'Override', PartName='/' + signature,
                    ContentType='application/vnd.ms-office.vbaProjectSignature')
                legacy[CONTENT] = serialize(content)
                signature_rels = xml(legacy['word/_rels/vbaProject.bin.rels'])
                etree.SubElement(signature_rels, REL + 'Relationship', Id='rIdOldSignature',
                    Type='http://schemas.microsoft.com/office/2006/relationships/vbaProjectSignature',
                    Target='vbaProjectSignature.bin')
                legacy['word/_rels/vbaProject.bin.rels'] = serialize(signature_rels)
                uploaded = self.library.upload(key, 1, OWNER, 'старый договор.docm', pack(legacy))
                self.assertFalse(uploaded['problems'])
                self.assertEqual(self.library.snapshot(key)[1], raw)
                self.library.publish(key, 1, OWNER, 'Анна', '', [], uploaded['draft']['id'])
                meta, prepared = self.library.snapshot(key)
                self.assertEqual(meta['version'], 2)
                result = unpack(prepared)
                self.assertEqual(macro_parts(result), macro_parts(trusted))
                self.assertNotIn(signature, result)
                self.assertNotIn(b'vbaProjectSignature', result[CONTENT])
                self.assertEqual(len(xml(result[DOC]).xpath('.//w:control', namespaces=NS)), 1)
                new_clean = unpack(self.library.documents.clean(key, prepared))
                self.assertEqual(text(xml(new_clean[DOC])), text(xml(clean[DOC])))
                for name in clean:
                    if name.startswith('word/') and name not in (DOC, DOC_RELS):
                        self.assertEqual(clean[name], new_clean[name], name)

    def test_legacy_docm_with_button_without_service_table_is_accepted(self):
        key = 'specons'
        _, raw = self.library.snapshot(key)
        legacy = unpack(raw)
        root = xml(legacy[DOC])
        table = service_tables(root)[0]
        table.getparent().remove(table)
        legacy[DOC] = serialize(root)
        prepared = self.library.documents.prepare(key, pack(legacy), '.docm')
        result = unpack(prepared)
        self.assertEqual(macro_parts(result), macro_parts(unpack(raw)))
        self.assertEqual(len(xml(result[DOC]).xpath('.//w:control', namespaces=NS)), 1)
        self.assertEqual(len(service_tables(xml(result[DOC]))), 1)
        self.assertEqual(text(xml(unpack(self.library.documents.clean(key, prepared))[DOC])), text(root))

    def test_rejects_unsupported_attachments_invalid_word_and_missing_fields(self):
        key = 'passport_security'
        _, raw = self.library.snapshot(key)
        invalid = unpack(raw)
        invalid['word/vbaProject.bin'] = b'not the trusted project'
        # A DOCM renamed to DOCX is not admitted through the passive import.
        external = unpack(raw)
        relations = xml(external[DOC_RELS])
        etree.SubElement(relations, REL + 'Relationship', Id='rIdExternalTemplate',
            Type='http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate',
            Target='https://example.invalid/template.dotx', TargetMode='External')
        external[DOC_RELS] = serialize(relations)
        for upload, suffix in ((pack(invalid), '.docx'), (pack(external), '.docm'),
                               (b'not a ZIP', '.docx')):
            with self.assertRaises(TemplateError):
                self.library.upload(key, 1, OWNER, 'bad' + suffix, upload)
        data = self.library.editor(key, OWNER)
        # An unsupported marker cannot be published even if other tags remain.
        block = next(b for b in data['blocks'] if b['editable'])
        with self.assertRaisesRegex(TemplateError, 'Неизвестные поля'):
            self.library.publish(key, 1, OWNER, 'Анна', '',
                                 [(block['id'], block['text'] + ' autozamena_999')])
        self.assertEqual(self.library.snapshot(key)[1], raw)
        self.assertEqual(len(self.library.history(key)['versions']), 1)

    def test_word_layout_exposes_all_editor_blocks_without_the_protected_table(self):
        def walk(nodes):
            for node in nodes:
                yield node
                if node['kind'] == 'table':
                    for row in node['rows']:
                        for cell in row:
                            yield from walk(cell['nodes'])
        for key in FILES:
            with self.subTest(key=key):
                before, raw = self.library.snapshot(key)
                editor = self.library.editor(key, OWNER)
                layout = editor['layout']
                groups = layout['sections'] + layout['extras']
                nodes = [node for group in groups for node in walk(group['nodes'])]
                ids = [node['id'] for node in nodes if node['kind'] == 'paragraph' and node['id']]
                self.assertEqual(len(ids), len(set(ids)))
                self.assertTrue({b['id'] for b in editor['blocks']} <= set(ids))
                self.assertTrue(any(node['kind'] == 'table' for node in nodes))
                self.assertTrue(all(240 <= group['paper']['width'] <= 1200 for group in layout['sections']))
                self.assertTrue(all(image['src'].startswith('data:image/png;base64,') for image in layout['images'].values()))
                self.assertFalse(any('СЛУЖЕБНАЯ ТАБЛИЦА' in r.get('text', '') for n in nodes if n['kind'] == 'paragraph' for r in n['runs']))
                self.assertEqual(self.library.snapshot(key), (before, raw))

    def test_preview_and_publish_share_the_text_and_formatting_pipeline(self):
        key = 'passport_security'
        original, raw = self.library.snapshot(key)
        editor = self.library.editor(key, OWNER)
        block = next(b for b in editor['blocks'] if b['editable'] and len(b['text']) > 100 and 'autozamena' not in b['text'])
        value = block['text'] + ' Уточнение условий.'
        fmt = {'align': 'center', 'fontSize': 15, 'bold': True, 'italic': False, 'underline': True}
        changes = [(block['id'], value, fmt)]
        projected = self.library.preview(key, 1, OWNER, changes)
        self.assertEqual(self.library.snapshot(key), (original, raw))
        self.assertEqual(next(b for b in projected['blocks'] if b['id'] == block['id'])['text'], value)
        # Preview tolerates a missing required placeholder so the employee can
        # review an unfinished draft; publication still refuses it.
        required = next(f['key'] for f in editor['fields'] if f['required'])
        removes = [(b['id'], b['text'].replace(required, '')) for b in editor['blocks'] if b['editable'] and required in b['text']]
        if removes and not any(required in b['text'] for b in editor['blocks'] if not b['editable']):
            self.assertTrue(self.library.preview(key, 1, OWNER, removes)['problems'])
            with self.assertRaises(TemplateError):
                self.library.publish(key, 1, OWNER, 'Анна', '', removes)
        with self.assertRaises(TemplateError):
            self.library.publish(key, 1, OWNER, 'Анна', '', [(block['id'], value, {'fontSize': 100})])
        result = self.library.publish(key, 1, OWNER, 'Анна', 'Проверка редактора Word', changes)
        self.assertEqual(result['active']['version'], 2)
        updated = self.library.snapshot(key)[1]
        self.assertEqual(self.library.editor(key, OWNER)['layout'], projected['layout'])
        files = unpack(updated)
        self.assertEqual(macro_parts(files), macro_parts(unpack(raw)))
        for name, contents in unpack(raw).items():
            if name != DOC:
                self.assertEqual(contents, files[name])
        p = xml(files[DOC]).xpath('.//w:p', namespaces=NS)[int(block['id'].split('#')[1])]
        self.assertEqual(p.find(W+'pPr').find(W+'jc').get(W+'val'), 'center')
        for run in p.xpath('.//w:r[w:t]', namespaces=NS):
            props = run.find(W+'rPr')
            self.assertEqual(props.find(W+'b').get(W+'val'), '1')
            self.assertEqual(props.find(W+'sz').get(W+'val'), '30')
            self.assertEqual(props.find(W+'u').get(W+'val'), 'single')
        with self.assertRaises(TemplateConflict):
            self.library.preview(key, 1, OWNER, changes)

    def test_preview_of_personal_draft_is_not_exposed_to_other_people(self):
        key = 'specons'
        _, original = self.library.snapshot(key)
        clean = self.library.documents.clean(key, original)
        draft = self.library.upload(key, 1, OWNER, 'draft.docx', clean)['draft']
        with self.assertRaises(TemplateConflict):
            self.library.preview(key, 1, str(uuid4()), [], draft['id'])
        self.assertIsNone(self.library.editor(key)['draft'])
        result = self.library.preview(key, 1, OWNER, [], draft['id'])
        self.assertTrue(result['layout']['sections'])
        self.assertEqual(self.library.snapshot(key)[1], original)

    def test_missing_catalog_does_not_reseed_from_bundled_templates(self):
        self.library.path.rename(self.directory / 'renamed.sqlite')
        with self.assertRaisesRegex(RuntimeError, 'restore'):
            TemplateLibrary(self.directory, ORIGINALS, CATALOG)
        self.assertFalse(self.library.path.exists())

    def test_production_restart_with_empty_storage_does_not_seed_old_versions(self):
        empty_storage = self.directory / 'empty-mount'
        with self.assertRaisesRegex(RuntimeError, 'check the data volume'):
            TemplateLibrary(empty_storage, ORIGINALS, CATALOG, allow_initialize=False)
        self.assertFalse(empty_storage.exists())

    def test_reset_requires_all_templates_and_removes_old_versions_and_document_history(self):
        source = self.directory / 'replacement-input'
        source.mkdir()
        with self.assertRaisesRegex(TemplateError, 'passport_security'):
            prepare_replacements(self.library, source)
        for key in FILES:
            _, raw = self.library.snapshot(key)
            (source / f'{key}.docx').write_bytes(self.library.documents.clean(key, raw))

        with TemporaryDirectory() as root:
            data = Path(root) / 'contracts'
            library = TemplateLibrary(data, ORIGINALS, CATALOG)
            library.upload('specons', 1, OWNER, 'draft.docx', (source / 'specons.docx').read_bytes())
            with closing(sqlite3.connect(data / 'jobs.sqlite')) as jobs, jobs:
                jobs.executescript("CREATE TABLE jobs (status TEXT); INSERT INTO jobs VALUES ('completed');")
            with closing(sqlite3.connect(data.parent / 'platform.sqlite')) as platform, platform:
                platform.executescript("""
                    CREATE TABLE workspace_document_owners (job_id TEXT);
                    INSERT INTO workspace_document_owners VALUES ('old_job');
                    CREATE TABLE sales_leads (id TEXT);
                    INSERT INTO sales_leads VALUES ('keep');
                """)
            files = data / 'files'
            files.mkdir()
            (files / 'old.docm').write_bytes(b'old contract')
            number_file = data / 'docs_numers' / 'number.txt'
            number_file.parent.mkdir()
            number_file.write_text('777')

            replacements = prepare_replacements(library, source)
            reset_documents(library, replacements, apply=True)
            restarted = TemplateLibrary(data, ORIGINALS, CATALOG, allow_initialize=False)
            self.assertTrue(all(item['versions'] == 1 and item['active']['version'] == 2
                                for item in restarted.list()))
            self.assertEqual(
                macro_parts(unpack(restarted.snapshot('sout')[1])),
                macro_parts(library.documents.donors['passport_security']),
            )
            self.assertIsNone(restarted.editor('specons', OWNER)['draft'])
            self.assertFalse(files.exists())
            self.assertEqual(number_file.read_text(), '777')
            with closing(sqlite3.connect(data / 'jobs.sqlite')) as jobs:
                self.assertEqual(jobs.execute('SELECT COUNT(*) FROM jobs').fetchone()[0], 0)
            with closing(sqlite3.connect(data.parent / 'platform.sqlite')) as platform:
                self.assertEqual(platform.execute('SELECT COUNT(*) FROM workspace_document_owners').fetchone()[0], 0)
                self.assertEqual(platform.execute('SELECT id FROM sales_leads').fetchone()[0], 'keep')

    def test_concurrent_publications_cannot_overwrite_each_other(self):
        key = 'passport_security'
        data = self.library.editor(key, OWNER)
        block = next(b for b in data['blocks'] if b['editable'] and 'autozamena' not in b['text'])
        def publish(value):
            try:
                result = self.library.publish(key, 1, str(uuid4()), value, '',
                    [(block['id'], block['text'] + ' ' + value)])
                return result['active']['version']
            except TemplateConflict:
                return 'conflict'
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(publish, ['Редакция А', 'Редакция Б']))
        self.assertCountEqual(results, [2, 'conflict'])
        self.assertEqual(len(self.library.history(key)['versions']), 2)
