"""Check that mutations appear in the independent observation tool output."""
import argparse
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import warnings
import zipfile
from pathlib import Path
from urllib.parse import quote

HERE = Path(__file__).resolve().parent


def read(path):
    return json.loads(path.read_text(encoding='utf-8'))


def write(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def run_audit(workspace, baseline, uploads, verdict):
    child = subprocess.run([sys.executable, '-B', str(HERE / 'result-audit.py'),
                            '--workspace', str(workspace), '--baseline', str(baseline),
                            '--uploads', str(uploads), '--output', str(verdict)],
                           capture_output=True, text=True, check=False)
    require(verdict.is_file(), f'未生成对照证据（退出码 {child.returncode}）')
    return child.returncode, read(verdict)


def require_failure(exit_code, verdict, code, path, course=None):
    require(exit_code == 0 and verdict['observationsComplete'], f'{code} 应能完成取证，实际退出 {exit_code}')
    match = next((issue for issue in verdict['issues']
                  if issue['code'] == code and issue['path'] == path and issue['course'] == course), None)
    require(match, f'缺少具体失败原因 {code} / {course} / {path}')
    return match


def clone(source, destination):
    destination.mkdir(mode=0o700)
    # Copy only audit inputs. No model key, session credentials or browser state.
    courses = [course['directoryName'] for course in read(source / 'state.json')['courses']]
    subprocess.run(['cp', '-a', '--reflink=auto',
                    *(str(source / name) for name in ('headteacher', 'state.json', *courses)),
                    str(destination)], check=True)


def controlled(run, output):
    require((run / 'round-1.json').is_file(), '控制数据需要已导出的模型轮次证据')
    original = run / 'workspace'
    baseline, uploads = run / 'input-audit.json', run / 'uploads.json'
    expected = read(baseline)
    state = read(original / 'state.json')
    probabilities = next(c for c in state['courses'] if c['name'] == '概率统计')
    micro = next(c for c in state['courses'] if c['name'] == '微观经济学')
    source_collection = probabilities['collections'][0]
    target_collection = micro['collections'][0]
    source_root = Path(probabilities['directoryName'])
    source_base = source_root / source_collection.get('mount', 'source-collections/'+source_collection['id'])
    source_files = read(original / source_root / 'source-collections' / (source_collection['id']+'.json'))['files']
    selected = min((f for f in source_files
                    if f['relative'] not in expected[micro['name']]['members'] and f['size'] > 0),
                   key=lambda f: (f['size'], f['relative']))
    member = selected['relative']
    target_base = Path(micro['directoryName']) / target_collection.get('mount', 'source-collections/'+target_collection['id'])
    source_bytes = (original / source_base / member).read_bytes()
    output.mkdir(mode=0o700)
    clean = output / 'control-clean'
    clone(original, clean)
    exit_code, verdict = run_audit(clean, baseline, uploads, output/'control-clean.json')
    require(exit_code == 0 and verdict['observationsComplete'] and not verdict['issues'], '未变异副本必须先通过同一审计')
    audited = next(c for c in verdict['courses'] if c['name'] == probabilities['name'])
    original_path = Path(audited['originals']['entries'][0]['path'])

    def wrong_course(workspace):
        path = workspace / target_base / member
        require(not path.exists(), '选到已存在于目标课的文件')
        path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(workspace / source_base / member, path)

    def changed_content(workspace):
        file = workspace / source_base / member
        replacement = file.with_name(file.name + '.control')
        replacement.write_bytes(bytes([source_bytes[0] ^ 1]) + source_bytes[1:])
        os.replace(replacement, file)

    def leave_upload_temp(workspace):
        temporary = workspace / '.upload-negative-control'
        temporary.mkdir()
        (temporary / 'source').write_text('leftover\n', encoding='utf-8')

    def erase_index(workspace):
        (workspace / probabilities['directoryName'] / 'INDEX.md').unlink()

    result = []
    scenarios = [
        ('missing', member, probabilities['name'], lambda ws: (ws / source_base / member).unlink()),
        ('extra', member, micro['name'], wrong_course),
        ('changed', member, probabilities['name'], changed_content),
        ('upload_temp_remaining', '.upload-negative-control', None, leave_upload_temp),
        ('index_missing', 'INDEX.md', probabilities['name'], erase_index),
    ]
    for code, path, course, mutate in scenarios:
        workspace = output / code
        clone(original, workspace)
        mutate(workspace)
        exit_code, verdict = run_audit(workspace, baseline, uploads, output / f'{code}.json')
        issue = require_failure(exit_code, verdict, code, path, course)
        result.append({'evidenceExitCode': exit_code, **issue})
        print(f'{code} 已查出  {course or ""} {path}')
    require((original / source_base / member).read_bytes() == source_bytes, '原冒烟文件被修改')
    original_results = []
    for code in ('original_missing', 'original_duplicate'):
        workspace = output / code
        clone(original, workspace)
        retained = workspace / original_path
        if code == 'original_missing':
            retained.unlink()
        else:
            canonical = f"{audited['sourceSha256']}-{audited['zipName']}"
            other = workspace / 'headteacher' / 'originals' / canonical
            other.parent.mkdir(parents=True, exist_ok=True)
            # Even two names for one inode violate the single-location contract.
            os.link(retained, other)
        exit_code, verdict = run_audit(workspace, baseline, uploads, output / f'{code}.json')
        issue = require_failure(exit_code, verdict, code, audited['zipName'], audited['name'])
        original_results.append({'evidenceExitCode': exit_code, **issue})
        print(f"{code} 已查出  {audited['name']} {audited['zipName']}")
    write(output / 'negative-controls.json', {'runId': run.name, 'controls': result,
                                              'originalControls': original_results})


def fixtures(root):
    spec = importlib.util.spec_from_file_location('input_audit', HERE / 'input-audit.py')
    scanner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(scanner)

    class LegacyName(zipfile.ZipInfo):
        def _encodeFilenameFlags(self):
            return b'caf\x82.txt', self.flag_bits

    long_name = '长' * 74 + '.md'
    entries = {
        'empty.txt': {'size': 0, 'sha256': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'},
        'café.txt': {'size': 15, 'sha256': 'eb6427a372f93c1ab9b7fab8d7c31b575ca8b733438d8c5375cc5a87b7bbf754'},
        long_name: {'size': 18, 'sha256': 'ece7ba5595d67c55210242a7703a66ff7ac4b7c6ced0eec394ac0967bc79e592'},
        'single.md': {'size': 19, 'sha256': '6668440a12db156d3f84764a8a820905d54de139d7ba8a53b12769293e510312'},
    }
    archive = root / 'fixture.zip'
    with zipfile.ZipFile(archive, 'w') as zipped:
        zipped.writestr('empty.txt', b'')
        zipped.writestr('empty-dir/', b'')
        zipped.writestr(LegacyName('café.txt'), b'legacy fixture\n')
        zipped.writestr(long_name, b'long-path fixture\n')
        zipped.writestr('single.md', b'standalone fixture\n')
    actual = scanner.inspect_zip(archive)
    require({name: {k: row[k] for k in ('size', 'sha256')} for name, row in actual['members'].items()} == entries,
            '固定 ZIP 样本路径／大小／摘要不符')
    require(actual['emptyDirectories'] == ['empty-dir'] and actual['legacyNamesCP437'] == ['café.txt']
            and len(long_name.encode()) == 225, '固定边界样本判定不符')
    duplicate = root / 'duplicate.zip'
    with warnings.catch_warnings(), zipfile.ZipFile(duplicate, 'w') as zipped:
        warnings.simplefilter('ignore', UserWarning)
        zipped.writestr('repeat.md', 'first')
        zipped.writestr('repeat.md', 'second')
    try:
        scanner.inspect_zip(duplicate)
    except ValueError as error:
        require('ZIP 重复路径' in str(error) and 'repeat.md' in str(error), '重复条目错误缺少路径')
    else:
        raise RuntimeError('重复 ZIP 路径被接受')
    skipped = root / 'expected-skip.zip'
    with zipfile.ZipFile(skipped, 'w') as zipped:
        zipped.writestr('AGENTS.md', 'ordinary source document')
        zipped.writestr('credentials.json', 'fixture')
    require(scanner.inspect_zip(skipped)['expectedSkipped'] == {'credentials.json': '凭据文件不能导入'},
            '预期跳过被记成可归档')

    ws = root / 'workspace'
    cid, gid, aid = 'fixture-course', 'a'*64, 'fixture-attachment'
    course = ws / '夹具课'
    group = course / 'source-collections' / gid
    (group / 'empty-dir').mkdir(parents=True)
    (course / 'originals').mkdir()
    (ws / 'headteacher/originals').mkdir(parents=True)
    source_path = f"originals/{actual['zipSha256']}-fixture.zip"
    shutil.copyfile(archive, course / source_path)
    in_group = ['empty.txt', 'café.txt', long_name]
    paths = {name: {**row, 'asset': False} for name, row in entries.items()}
    indexed = []
    with zipfile.ZipFile(archive) as zipped:
        for order, (name, row) in enumerate(paths.items()):
            rel = f'source-collections/{gid}/{name}' if name in in_group else 'originals/single.md'
            (course / rel).write_bytes(zipped.read(name))
            record = {**row, 'name': name, 'id': f'material-{order}', 'relativePath': rel}
            if name in in_group:
                record['locations'] = [{'collection': gid, 'relative': name}]
            indexed.append(record)
    manifest = {'id': gid, 'files': [{'relative': name, **paths[name]} for name in in_group],
                'skipped': [], 'emptyDirectories': ['empty-dir']}
    write(group.with_suffix('.json'), manifest)
    index = {'id': gid, 'count': 3, 'assets': 0, 'documents': 3, 'skipped': 0}
    upload = {'id': aid, 'name': 'fixture.zip', 'size': actual['zipBytes'], 'sha256': actual['zipSha256']}
    attachment = {**upload, 'relativePath': source_path, 'locationCourseId': cid}
    rows = [f'## {record["name"]}\n\n- 原件：[打开文件]({quote(record["relativePath"],safe="/")})\n'
            f'- SHA-256：{record["sha256"]}' for record in indexed]
    catalog = '\n\n'.join(['# 夹具课：资料索引', '本索引收录资料 4 份。', *rows])
    (course / 'INDEX.md').write_text('<!-- MENTORY:CATALOG:START -->\n'+catalog+'\n<!-- MENTORY:CATALOG:END -->\n', encoding='utf-8')
    course_state = {'id': cid, 'name': '夹具课', 'directoryName': '夹具课', 'materials': indexed,
                    'collections': [index], 'teacherId': 'fixture-teacher'}
    state = {'workspaceId': 'fixture', 'courses': [course_state], 'advisorFiles': [attachment]}
    write(ws / 'state.json', state)
    baseline, uploads = root / 'baseline.json', root / 'uploads.json'
    write(baseline, {'夹具课': actual})
    write(uploads, {'files': [upload]})
    exit_code, verdict = run_audit(ws, baseline, uploads, root / 'pass.json')
    require(exit_code == 0 and verdict['observationsComplete'] and not verdict['issues'] and verdict['courses'][0]['exactPaths'] == 4,
            f'已知四件应通过 {verdict["issues"]}')
    leave_temp = ws / '.upload-fixture'
    leave_temp.mkdir()
    exit_code, verdict = run_audit(ws, baseline, uploads, root / 'upload-temp.json')
    require_failure(exit_code, verdict, 'upload_temp_remaining', leave_temp.name, None)
    leave_temp.rmdir()
    advisor_copy = ws / 'headteacher' / source_path
    course_copy = course / source_path
    os.link(course_copy, advisor_copy)
    exit_code, verdict = run_audit(ws, baseline, uploads, root / 'original-duplicate.json')
    require_failure(exit_code, verdict, 'original_duplicate', 'fixture.zip', '夹具课')
    advisor_copy.unlink()
    course_copy.rename(advisor_copy)
    exit_code, verdict = run_audit(ws, baseline, uploads, root / 'unassigned-original.json')
    require_failure(exit_code, verdict, 'original_not_assigned', 'fixture.zip', '夹具课')
    advisor_copy.unlink()
    exit_code, verdict = run_audit(ws, baseline, uploads, root / 'original-missing.json')
    require_failure(exit_code, verdict, 'original_missing', 'fixture.zip', '夹具课')
    shutil.copyfile(archive, course_copy)
    (course / 'originals/single.md').write_bytes(b'wrong standalone!!!')
    exit_code, verdict = run_audit(ws, baseline, uploads, root / 'standalone-changed.json')
    require_failure(exit_code, verdict, 'standalone_digest', 'originals/single.md', '夹具课')
    (course / 'originals/single.md').write_bytes(b'standalone fixture\n')
    del indexed[-1]['sha256']
    write(ws / 'state.json', state)
    exit_code, verdict = run_audit(ws, baseline, uploads, root / 'standalone-no-sha.json')
    require_failure(exit_code, verdict, 'unverified_material', 'originals/single.md', '夹具课')
    print('固定夹具通过：空文件、空目录、重复路径拒绝、CP437、225 字节路径、预期跳过、单件摘要及缺摘要')


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument('--run', type=Path)
    parser.add_argument('--output', type=Path)
    parser.add_argument('--fixtures', action='store_true')
    args = parser.parse_args()
    if args.fixtures and not args.run and not args.output:
        with tempfile.TemporaryDirectory(prefix='mentory-smoke-fixtures-') as directory:
            fixtures(Path(directory))
    elif args.run and args.output and not args.fixtures:
        run, output = args.run.resolve(), args.output.resolve()
        require(not output.is_relative_to(run), '控制产物必须和原冒烟证据隔离')
        controlled(run, output)
    else:
        parser.error('使用 --fixtures 或 --run <运行目录> --output <新目录>')


if __name__ == '__main__':
    main()
