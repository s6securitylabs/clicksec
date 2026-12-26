#!/usr/bin/env python3
"""Validate bounded upstream notice references against pinned package manifests.

Only package.json and notice bodies are read from archives. Nothing is extracted,
installed or executed. References remain separate from shipped notice evidence.
"""
import base64
import hashlib
import json
from pathlib import PurePosixPath
import re
import tarfile

NOTICE = re.compile(r'(?:(?:MIT|Apache|BSD)[-_])?(?:licen[sc]e|notice|copying|copyright)(?:[._-][A-Za-z0-9_-]+)*', re.I)
DENIED = re.compile(r'(?:secrets?|credentials?|private|auth|cookies?|keystore)(?:[._-].*)?', re.I)
LIMIT = 16 * 1024 * 1024
TOTAL_LIMIT = 64 * 1024 * 1024


def verify_integrity(content, integrity):
    """Accept a registry SHA-512/SHA-256 integrity pin; never silently downgrade."""
    candidates = []
    for token in integrity.split():
        algorithm, separator, encoded = token.partition('-')
        if separator and algorithm in ('sha512', 'sha256'):
            expected = base64.b64decode(encoded, validate=True)
            candidates.append((algorithm, expected))
    strongest = 'sha512' if any(a == 'sha512' for a, _ in candidates) else 'sha256'
    if any(hashlib.new(algorithm, content).digest() == expected
           for algorithm, expected in candidates if algorithm == strongest):
        return strongest
    raise ValueError('archive integrity mismatch or unsupported integrity')


def safe_member(name):
    path = PurePosixPath(name)
    return bool(path.parts and not path.is_absolute() and '..' not in path.parts and
                all(not p.startswith('.') and not DENIED.fullmatch(p) for p in path.parts))


def readme_notice(content):
    """Retain a complete MIT/BSD license section, including its attribution.

    A license label or URL is insufficient. Keep exact bytes and offsets so the
    section can be checked against the integrity-verified upstream document.
    """
    heading = re.search(rb'(?im)^(?:#{1,6}[ \t]+)?licen[sc]e(?:[ \t]*\r?$)', content)
    if not heading:
        return None
    section = content[heading.start():]
    next_heading = re.search(rb'(?m)^#{1,6}[ \t]+', section[heading.end() - heading.start():])
    if next_heading:
        section = section[:heading.end() - heading.start() + next_heading.start()]
    lowered = b' '.join(section.lower().split())
    mit = all(term in lowered for term in (
        b'permission is hereby granted, free of charge, to any person obtaining a copy', b'copyright',
        b'use, copy, modify, merge, publish', b'distribute, sublicense',
        b'sell copies', b'subject to the following conditions',
        b'copyright notice and this permission notice shall be included in all copies or substantial portions',
        b'the software is provided', b'in no event shall the authors or copyright holders be liable for any claim',
        b'warranty of any kind', b'merchantability', b'fitness for a particular purpose',
        b'noninfringement', b'liable for any claim', b'damages or other liability',
        b'contract', b'tort', b'other dealings in the software'))
    bsd = all(term in lowered for term in (
        b'copyright', b'redistribution and use in source and binary forms',
        b'with or without modification', b'permitted provided that the following conditions',
        b'redistributions of source code must retain the above copyright notice', b'list of conditions',
        b'following disclaimer', b'redistributions in binary form must reproduce the above copyright notice',
        b'documentation and/or other materials', b'this software is provided',
        b'express or implied warranties', b'merchantability', b'fitness for a particular purpose',
        b'disclaimed', b'in no event shall', b'be liable for any direct, indirect, incidental, special, exemplary, or consequential damages',
        b'loss of use, data, or profits', b'business interruption', b'however caused',
        b'theory of liability', b'contract', b'strict liability', b'tort', b'negligence',
        b'even if advised of the possibility of such damage'))
    if not (mit or bsd):
        return None
    return dict(content=section, documentSha256=hashlib.sha256(content).hexdigest(),
                sectionOffset=heading.start(), sectionBytes=len(section))


def notice_references(stream, rows, include_readme_notices=False):
    """Require an exact manifest hash and identity before associating notices.

    A notice in an ancestor applies only within that archive's package root.
    A manifest belonging to an intervening different package stops inheritance.
    """
    manifests, notices = {}, {}
    total, count = 0, 0
    with tarfile.open(fileobj=stream, mode='r|*') as archive:
        for member in archive:
            count += 1
            if count > 100000:
                raise ValueError('archive member count exceeds bound')
            if not safe_member(member.name) or not member.isfile():
                continue
            path = PurePosixPath(member.name)
            is_readme = include_readme_notices and path.name.lower() in ('readme', 'readme.md', 'readme.markdown')
            if path.name != 'package.json' and not NOTICE.fullmatch(path.name) and not is_readme:
                continue
            if member.size > LIMIT or total + member.size > TOTAL_LIMIT:
                raise ValueError('metadata/notice content exceeds bound')
            with archive.extractfile(member) as file:
                content = file.read(LIMIT + 1)
            if len(content) != member.size:
                raise ValueError('archive member length mismatch')
            total += len(content)
            if path.name == 'package.json':
                try:
                    metadata = json.loads(content)
                except (ValueError, UnicodeError):
                    continue
                if not isinstance(metadata, dict):
                    continue
                if str(path) in manifests:
                    raise ValueError('duplicate archive manifest')
                manifests[str(path)] = (metadata, hashlib.sha256(content).hexdigest())
            elif is_readme:
                section = readme_notice(content)
                if section:
                    if str(path) in notices:
                        raise ValueError('duplicate archive notice')
                    notices[str(path)] = section
            else:
                if str(path) in notices:
                    raise ValueError('duplicate archive notice')
                notices[str(path)] = dict(content=content)
    result = []
    for row in rows:
        references = []
        for name, (metadata, digest) in manifests.items():
            if digest != row['sha256'] or (metadata.get('name'), metadata.get('version')) != (row['name'], row['version']):
                continue
            root = PurePosixPath(name).parent
            for parent in (root, *root.parents):
                if str(parent) == '.':
                    break
                other = manifests.get(str(parent / 'package.json'))
                if parent != root and other and (other[0].get('name'), other[0].get('version')) != (row['name'], row['version']):
                    break
                for notice, text in notices.items():
                    if PurePosixPath(notice).parent == parent:
                        content = text['content']
                        references.append(dict(archiveManifest=name, manifestSha256=digest,
                                               archiveNotice=notice, sha256=hashlib.sha256(content).hexdigest(),
                                               **text, shippedInsideImage=False))
                if references:
                    break
        result.append(dict(row=row, references=references,
                           status='EXACT_MANIFEST_UPSTREAM_TEXT_REFERENCE' if references else 'UNRESOLVED'))
    return result
