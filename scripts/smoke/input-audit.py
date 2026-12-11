"""Stream the original ZIPs into a baseline independent of Mentory state."""
import argparse
import hashlib
import json
import re
import stat
import subprocess
import zipfile
from collections import Counter
from html.parser import HTMLParser
from pathlib import Path, PurePosixPath
from urllib.parse import quote, unquote, urljoin, urlsplit

TOPICS = ('概率统计', '微观经济学', '微分方程', '财务会计')
PICTURES = set('.png .jpg .jpeg .webp .gif'.split())
ORIGIN = 'https://archive.invalid'


class ImageReferences(HTMLParser):
    def __init__(self, document):
        super().__init__()
        self.base = f'{ORIGIN}/contents/{quote(document)}'
        self.images = set()

    def handle_starttag(self, tag, attributes):
        reference = dict(attributes).get('src') if tag == 'img' else None
        if not reference or reference.startswith(('/', '\\')) or urlsplit(reference).scheme:
            return
        resolved = urlsplit(urljoin(self.base, reference))
        if f'{resolved.scheme}://{resolved.netloc}' != ORIGIN or not resolved.path.startswith('/contents/'):
            return
        components = [unquote(part) for part in resolved.path.removeprefix('/contents/').split('/')]
        if all(part and part not in ('.', '..') and not any(ch in part for ch in '/\\\0') for part in components):
            self.images.add('/'.join(components))


def markdown_images(documents):
    if not documents:
        return set()
    # Independently take the links from rendered Markdown, never the product
    # manifest or the registration module's classifier.
    script = """const md=require('markdown-it')({html:false});let input='';
    process.stdin.setEncoding('utf8').on('data',s=>input+=s).on('end',()=>
      process.stdout.write(JSON.stringify(JSON.parse(input).map(text=>md.render(text)))));"""
    child = subprocess.run(['node', '-e', script], cwd=Path(__file__).resolve().parents[2],
                           input=json.dumps(list(documents.values())), encoding='utf-8',
                           stdout=subprocess.PIPE, check=True)
    images = set()
    for name, rendered in zip(documents, json.loads(child.stdout), strict=True):
        parser = ImageReferences(name)
        parser.feed(rendered)
        parser.close()
        images.update(parser.images)
    return images


def signature(st):
    return st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns


def digest(file):
    return hashlib.file_digest(file, 'sha256').hexdigest()


def parent_directories(names):
    return {str(parent) for name in names for parent in PurePosixPath(name).parents
            if str(parent) != '.'}


def inspect_zip(archive):
    before = archive.lstat()
    if not stat.S_ISREG(before.st_mode):
        raise ValueError(f'{archive.name} 不是普通文件')
    with archive.open('rb') as source:
        zip_sha = digest(source)
        with zipfile.ZipFile(source) as package:
            entries = {}
            members = {}
            markdown = {}
            legacy_names = []
            for info in package.infolist():
                name = info.filename.removesuffix('/') if info.is_dir() else info.filename
                if (info.filename != info.orig_filename
                        or any(part in ('', '.', '..') for part in name.split('/'))
                        or any(ord(ch) < 32 or ch in '\\:' for ch in name)):
                    raise ValueError(f'ZIP 路径无效 {archive.name} / {name!r}')
                if name in entries:
                    raise ValueError(f'ZIP 重复路径 {archive.name} / {name}')
                mode = stat.S_IFMT(info.external_attr >> 16) if info.create_system == 3 else 0
                if mode not in (0, stat.S_IFDIR if info.is_dir() else stat.S_IFREG):
                    raise ValueError(f'ZIP 存在非普通条目 {archive.name} / {name}')
                entries[name] = info
                if not info.flag_bits & 0x800 and not name.isascii():
                    legacy_names.append(name)
            for directory in parent_directories(entries):
                if directory in entries and not entries[directory].is_dir():
                    raise ValueError(f'ZIP 文件占用目录路径 {archive.name} / {directory}')
            for name, info in entries.items():
                if info.is_dir():
                    continue
                path = PurePosixPath(name)
                suffix = path.suffix.lower()
                reason = None
                if any(part.startswith(('.', '~$')) for part in path.parts):
                    reason = '隐藏或临时项'
                elif re.fullmatch(r'(?:deepseek|credentials?|secrets?|api[-_ ]?key)(?:\.[^.]+)?', path.name, re.I):
                    reason = '凭据文件不能导入'
                elif suffix in PICTURES and info.file_size > 50 * 1024**2:
                    reason = '图片超过 50 MiB'
                with package.open(info) as file:
                    members[name] = {'size': info.file_size, 'sha256': digest(file), 'expectedSkip': reason}
                if not reason and suffix == '.md' and info.file_size <= 50 * 1024**2:
                    text = package.read(info).decode('utf-8', errors='replace')
                    if '![' in text and '\0' not in text:
                        markdown[name] = text
        if signature(source_stat := archive.lstat()) != signature(before):
            raise ValueError(f'生成基线时 ZIP 被修改 {archive.name}')

    images = markdown_images(markdown)
    for name, row in members.items():
        path = PurePosixPath(name)
        row['asset'] = not row['expectedSkip'] and path.suffix.lower() in PICTURES and name in images
    directories = {name for name, info in entries.items() if info.is_dir()}
    files_as_parents = parent_directories(entries)
    expected_paths = [name for name, row in members.items() if not row['expectedSkip']]
    signatures = Counter((row['size'], row['sha256']) for row in members.values())
    documents = [members[name] for name in expected_paths if not members[name]['asset']]
    return {
        'zipName': archive.name, 'zipBytes': source_stat.st_size, 'zipSha256': zip_sha,
        'members': members, 'emptyDirectories': sorted(directories - files_as_parents),
        'legacyNamesCP437': legacy_names,
        'documents': len(documents),
        'indexedRecords': len(documents),
        'uniqueDocuments': len({row['sha256'] for row in documents}),
        'assets': sum(row['asset'] for row in members.values()),
        'duplicateExtraCopies': sum(count - 1 for count in signatures.values()),
        'expectedSkipped': {name: row['expectedSkip'] for name, row in members.items() if row['expectedSkip']},
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--sources', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    result = {topic: inspect_zip(args.sources / f'2026_{topic}.zip') for topic in TOPICS}
    with args.output.open('x', encoding='utf-8') as file:
        json.dump(result, file, ensure_ascii=False, indent=2)
        file.write('\n')


if __name__ == '__main__':
    main()
