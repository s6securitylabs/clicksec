import base64
import hashlib
import importlib.util
from io import BytesIO
import json
from pathlib import Path
import tarfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('remediation', Path(__file__).parents[1] / 'clicksec-remediation-evidence.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

MIT_TERMS = (b'Copyright (c) 2026 Owner\n\n'
             b'Permission is hereby granted, free of charge, to any person obtaining a copy\n'
             b'of this software and associated documentation files (the "Software"), to deal\n'
             b'in the Software without restriction, including without limitation the rights\n'
             b'to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies\n'
             b'of the Software, and to permit persons to whom the Software is furnished to do\n'
             b'so, subject to the following conditions:\n\n'
             b'The above copyright notice and this permission notice shall be included in all\n'
             b'copies or substantial portions of the Software.\n\n'
             b'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR\n'
             b'IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,\n'
             b'FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE\n'
             b'AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER\n'
             b'LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,\n'
             b'OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE\n'
             b'SOFTWARE.\n')

BSD_TERMS = (b'Copyright (c) 2026 Owner\nAll rights reserved.\n\n'
             b'Redistribution and use in source and binary forms, with or without modification,\n'
             b'are permitted provided that the following conditions are met:\n\n'
             b'* Redistributions of source code must retain the above copyright notice, this\n'
             b'  list of conditions and the following disclaimer.\n'
             b'* Redistributions in binary form must reproduce the above copyright notice,\n'
             b'  this list of conditions and the following disclaimer in the documentation\n'
             b'  and/or other materials provided with the distribution.\n\n'
             b'THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"\n'
             b'AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE\n'
             b'IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE\n'
             b'DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE\n'
             b'FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL\n'
             b'DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR\n'
             b'SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER\n'
             b'CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,\n'
             b'OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE\n'
             b'OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.\n')


class NoticeReferenceTests(unittest.TestCase):
    def archive(self, entries):
        stream = BytesIO()
        with tarfile.open(fileobj=stream, mode='w') as archive:
            for name, content in entries:
                member = tarfile.TarInfo(name)
                member.size = len(content)
                archive.addfile(member, BytesIO(content))
        stream.seek(0)
        return stream

    def row(self, content=None):
        content = content or b'{"name":"pkg","version":"1.0.0"}'
        return dict(name='pkg', version='1.0.0', sha256=hashlib.sha256(content).hexdigest())

    def test_exact_manifest_and_notice_bytes(self):
        manifest = b'{"name":"pkg","version":"1.0.0"}'
        result = m.notice_references(self.archive([('package/package.json', manifest),
                                                  ('package/LICENSE', b'Exact\xffnotice\n')]), [self.row()])[0]
        self.assertEqual(result['status'], 'EXACT_MANIFEST_UPSTREAM_TEXT_REFERENCE')
        self.assertEqual(result['references'][0]['content'], b'Exact\xffnotice\n')
        self.assertFalse(result['references'][0]['shippedInsideImage'])

    def test_name_version_alone_does_not_match_changed_manifest(self):
        result = m.notice_references(self.archive([('package/package.json', b'{ "name":"pkg","version":"1.0.0"}'),
                                                  ('package/LICENSE', b'notice')]), [self.row()])[0]
        self.assertEqual(result['status'], 'UNRESOLVED')

    def test_prefixed_mit_notice_is_retained(self):
        result = m.notice_references(self.archive([
            ('package/package.json', b'{"name":"pkg","version":"1.0.0"}'),
            ('package/MIT-LICENSE.txt', b'exact notice')]), [self.row()])[0]
        self.assertEqual(result['references'][0]['content'], b'exact notice')

    def test_same_hash_cannot_be_claimed_as_another_package(self):
        row = self.row()
        row['name'] = 'different'
        result = m.notice_references(self.archive([('package/package.json', b'{"name":"pkg","version":"1.0.0"}'),
                                                  ('package/LICENSE', b'notice')]), [row])[0]
        self.assertEqual(result['references'], [])

    def test_nested_same_package_manifest_can_use_parent_notice(self):
        manifest = b'{"name":"pkg","version":"1.0.0"}'
        result = m.notice_references(self.archive([('package/build/package.json', manifest),
                                                  ('package/package.json', manifest),
                                                  ('package/LICENSE', b'notice')]), [self.row()])[0]
        self.assertTrue(any(r['archiveManifest'] == 'package/build/package.json' for r in result['references']))

    def test_different_package_boundary_refuses_parent_notice(self):
        result = m.notice_references(self.archive([
            ('package/package.json', b'{"name":"other","version":"1"}'),
            ('package/nested/package.json', b'{"name":"pkg","version":"1.0.0"}'),
            ('package/LICENSE', b'wrong notice')]), [self.row()])[0]
        self.assertEqual(result['references'], [])

    def test_same_package_different_version_refuses_parent_notice(self):
        result = m.notice_references(self.archive([
            ('package/package.json', b'{"name":"pkg","version":"2.0.0"}'),
            ('package/nested/package.json', b'{"name":"pkg","version":"1.0.0"}'),
            ('package/LICENSE', b'wrong version notice')]), [self.row()])[0]
        self.assertEqual(result['references'], [])

    def test_forbidden_source_paths_are_never_read(self):
        entries = [('package/.env', b'forbidden'), ('package/code.js', b'forbidden'),
                   ('package/auth/package.json', b'forbidden'), ('package/../LICENSE', b'forbidden'),
                   ('package/auth-config/LICENSE', b'forbidden'),
                   ('package/credentials.json/LICENSE', b'forbidden'),
                   ('package/secret-data/LICENSE', b'forbidden'),
                   ('/package/LICENSE', b'forbidden')]
        with patch.object(tarfile.TarFile, 'extractfile', side_effect=AssertionError('must not read')):
            self.assertEqual(m.notice_references(self.archive(entries), [self.row()])[0]['references'], [])

    def test_oversize_refused_before_read(self):
        with patch.object(m, 'LIMIT', 4), patch.object(tarfile.TarFile, 'extractfile', side_effect=AssertionError('must not read')):
            with self.assertRaisesRegex(ValueError, 'bound'):
                m.notice_references(self.archive([('package/LICENSE', b'12345')]), [])

    def test_duplicate_notices_and_manifests_fail(self):
        for name, content in [('package/LICENSE', b'notice'), ('package/package.json', b'{}')]:
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, 'duplicate'):
                m.notice_references(self.archive([(name, content), (name, content)]), [])

    def test_sha512_integrity_and_corruption(self):
        content = b'archive'
        pin = 'sha512-' + base64.b64encode(hashlib.sha512(content).digest()).decode()
        self.assertEqual(m.verify_integrity(content, pin), 'sha512')
        for bad in ['sha1-ignored', pin]:
            with self.assertRaises(ValueError):
                m.verify_integrity(b'changed', bad)

    def test_readme_full_terms_preserve_bytes_offsets_and_document_hash(self):
        license_text = b'## License\r\n' + MIT_TERMS.replace(b'\n', b'\r\n')
        document = b'# Package\r\nOverview\r\n' + license_text + b'## Links\r\n'
        notice = m.readme_notice(document)
        self.assertEqual(notice['content'], license_text)
        self.assertEqual(notice['sectionOffset'], len(b'# Package\r\nOverview\r\n'))
        self.assertEqual(notice['documentSha256'], hashlib.sha256(document).hexdigest())

    def test_readme_label_link_and_incomplete_terms_are_not_full_text(self):
        for content in [b'## License\nMIT', b'## License\nhttps://example.org/LICENSE',
                        b'## License\nCopyright Owner\nPermission is hereby granted',
                        b'## License\nCopyright Owner\nPermission is hereby granted\n'
                        b'THE SOFTWARE IS PROVIDED AS IS\nother dealings in the Software.\n']:
            self.assertIsNone(m.readme_notice(content))

    def test_readme_wrapped_terms_keep_original_newlines(self):
        document = b'## License\n' + MIT_TERMS
        self.assertEqual(m.readme_notice(document)['content'], document)

    def test_readme_requires_explicit_collection_option(self):
        document = b'## License\n' + MIT_TERMS
        entries = [('package/package.json', b'{"name":"pkg","version":"1.0.0"}'),
                   ('package/README.md', document)]
        self.assertEqual(m.notice_references(self.archive(entries), [self.row()])[0]['references'], [])
        refs = m.notice_references(self.archive(entries), [self.row()], True)[0]['references']
        self.assertEqual(refs[0]['content'], document)

    def test_mismatching_strongest_integrity_cannot_downgrade(self):
        content = b'archive'
        sha512 = 'sha512-' + base64.b64encode(hashlib.sha512(b'changed').digest()).decode()
        sha256 = 'sha256-' + base64.b64encode(hashlib.sha256(content).digest()).decode()
        with self.assertRaises(ValueError):
            m.verify_integrity(content, sha512 + ' ' + sha256)

    def test_full_bsd_terms_and_truncated_counterexamples(self):
        document = b'## License\n' + BSD_TERMS
        self.assertEqual(m.readme_notice(document)['content'], document)
        for term in [b'documentation\n  and/or other materials', b'EXPRESS OR IMPLIED WARRANTIES',
                     b'LOSS OF USE, DATA, OR PROFITS', b'copyright notice',
                     b'must retain', b'must reproduce', b'IN NO EVENT SHALL',
                     b'BE LIABLE\nFOR ANY']:
            with self.subTest(term=term):
                self.assertIsNone(m.readme_notice(document.replace(term, b'omitted')))
        fragments = (b'## License\nCopyright Owner\nRedistributions of source code\n'
                     b'Redistributions in binary form\nTHIS SOFTWARE IS PROVIDED\n'
                     b'even if advised of the possibility of such damage\n')
        self.assertIsNone(m.readme_notice(fragments))

    def test_mit_obligations_and_liability_prefix_cannot_be_removed(self):
        document = b'## License\n' + MIT_TERMS
        for term in [b'shall be included', b'IN NO EVENT SHALL THE',
                     b'subject to the following conditions']:
            with self.subTest(term=term):
                self.assertIsNone(m.readme_notice(document.replace(term, b'omitted')))


if __name__ == '__main__':
    unittest.main()
