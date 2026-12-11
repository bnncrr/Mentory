"""Gather disk, upload and ZIP comparison evidence without issuing a verdict."""
import argparse
import hashlib
import json
import os
import re
import stat
from collections import Counter, defaultdict
from pathlib import Path, PurePosixPath
from urllib.parse import unquote

HEX = re.compile(r'[a-f0-9]{64}')


def read_json(file):
    return json.loads(file.read_text(encoding='utf-8'))


def files_under(root):
    """Return actual regular files, directories and special nodes. Never follow links."""
    files, directories, special = {}, set(), []
    try:
        mode = root.lstat().st_mode
    except FileNotFoundError:
        return files, directories, special
    if not stat.S_ISDIR(mode):
        return files, directories, ['.']
    for child in sorted(root.iterdir()):
        mode = child.lstat().st_mode
        if stat.S_ISREG(mode):
            files[child.name] = child
        elif stat.S_ISDIR(mode):
            directories.add(child.name)
            found, subdirs, unusual = files_under(child)
            files.update({f'{child.name}/{name}': file for name, file in found.items()})
            directories.update(f'{child.name}/{name}' for name in subdirs)
            special.extend(f'{child.name}/{name}' for name in unusual)
        else:
            special.append(child.name)
    return files, directories, special


def safe_path(name):
    return (isinstance(name, str) and all(part not in ('', '.', '..') for part in name.split('/'))
            and not any(ord(ch) < 32 or ch in '\\:' for ch in name))


def sha(file):
    with os.fdopen(os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as data:
        before = os.fstat(data.fileno())
        if not stat.S_ISREG(before.st_mode):
            raise ValueError(f'校验对象不是普通文件 {file.name}')
        checksum = hashlib.file_digest(data, 'sha256').hexdigest()
        after = os.fstat(data.fileno())
        if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
            raise ValueError(f'校验时文件发生变化 {file.name}')
        return after.st_size, checksum


def reported(row):
    return row.get('size'), row.get('sha256')


def covered_paths(name):
    return {parent.as_posix() for parent in PurePosixPath(name).parents if parent.as_posix() != '.'}


def compare(expected, actual):
    differences = {key: [] for key in ('missing', 'extra', 'changed', 'renamed')}
    missing, extra = {}, []
    for name in sorted(expected.keys() | actual.keys()):
        rows = actual.get(name, [])
        if name not in expected:
            extra.extend(rows)
        elif not rows:
            missing[name] = expected[name]
        else:
            match = next((i for i, row in enumerate(rows) if reported(row) == reported(expected[name])), 0)
            row = rows[match]
            if reported(row) != reported(expected[name]):
                differences['changed'].append({**row, 'expectedSha256': expected[name]['sha256'],
                                               'expectedSize': expected[name]['size']})
            extra.extend(rows[:match] + rows[match+1:])
    by_digest = defaultdict(list)
    for i, row in enumerate(extra):
        by_digest[reported(row)].append(i)
    consumed = set()
    for name, row in missing.items():
        options = by_digest[reported(row)]
        if options:
            index = options.pop()
            consumed.add(index)
            differences['renamed'].append({**extra[index], 'original': name})
        else:
            differences['missing'].append({'path': name, **row})
    differences['extra'] = [row for i, row in enumerate(extra) if i not in consumed]
    return differences


def audit(workspace, baseline, uploads):
    for root in (workspace, workspace / 'headteacher'):
        if root.is_symlink():
            raise ValueError(f'审计根路径是链接 {root.name}')
    state = read_json(workspace / 'state.json')
    issues = []

    def fail(code, path, detail, course=None):
        issues.append({'code': code, 'path': path, 'detail': detail, 'course': course})

    upload_temps = []

    by_course = defaultdict(list)
    for course in state['courses']:
        by_course[course['name']].append(course)
    for name in sorted(by_course.keys() - baseline.keys()):
        fail('unexpected_course', name, '工作区存在额外课程', name)
    course_dirs = {}
    for course in state['courses']:
        name = course.get('directoryName')
        if not safe_path(name) or '/' in name or name.startswith('.') or name == 'headteacher':
            fail('course_identity', course['name'], '课程目录名称无效或缺失', course['name'])
            continue
        folder = workspace / name
        if folder.is_symlink() or not folder.is_dir() or name in course_dirs.values():
            fail('course_identity', course['name'], '课程目录缺失、重复或为链接', course['name'])
            continue
        course_dirs[course['id']] = name
    for owner in [workspace, workspace / 'headteacher', *(workspace / name for name in course_dirs.values())]:
        for child in (owner.iterdir() if owner.is_dir() else []):
            if child.name.startswith('.upload-'):
                name = child.relative_to(workspace).as_posix()
                upload_temps.append(name)
                fail('upload_temp_remaining', name, '仍有上传临时目录')

    headteacher = workspace / 'headteacher'
    advisor_disk, _, advisor_special = files_under(headteacher / 'originals')
    advisor_disk = {f'originals/{name}': file for name, file in advisor_disk.items()}
    for name in advisor_special:
        fail('unverified', f'headteacher/originals/{name}', '班主任空间存在非普通条目')
    retained_uploads = state['advisorFiles']
    upload_rows = uploads['files']
    for rows, label in ((retained_uploads, '原件位置'), (upload_rows, '上传回执')):
        if Counter(row['name'] for row in rows) != Counter(row['zipName'] for row in baseline.values()):
            fail('attachment_identity', 'advisorFiles', f'{label}必须正好包含每个基线包各一份')
        if len({row.get('id') for row in rows}) != len(rows) or any(not row.get('id') for row in rows):
            fail('attachment_identity', 'advisorFiles', f'{label}包含缺失或重复的附件 ID')
    results, claimed_advisor = [], set()

    for topic, source in baseline.items():
        raw = source['members']
        expected = {name: row for name, row in raw.items() if not row['expectedSkip']}
        indexed_records = source['indexedRecords']
        summary = {'name': topic, 'zipName': source['zipName'], 'sourceSha256': source['zipSha256'],
                   'expectedPaths': len(expected), 'expectedSkipped': source['expectedSkipped'],
                   'documents': source['documents'], 'assets': source['assets'],
                   'expectedStudentFiles': indexed_records + source['assets'],
                   'expectedIndexedRecords': indexed_records,
                   'originals': {'verified': False, 'entries': []},
                   'differences': compare(expected, {})}
        results.append(summary)
        for name, reason in source['expectedSkipped'].items():
            fail('expected_skip', name, reason, topic)
        matching_upload = [row for row in retained_uploads if row['name'] == source['zipName']]
        incoming = matching_upload[0] if len(matching_upload) == 1 else {}
        attachment_id = incoming.get('id')
        incoming_path = incoming.get('relativePath')
        copies = [row for row in upload_rows if row['name'] == source['zipName']]
        source_signature = (source['zipBytes'], source['zipSha256'])
        identity = (attachment_id is not None and len(copies) == 1 and copies[0]['id'] == attachment_id
                    and reported(copies[0]) == source_signature == reported(incoming))
        candidates = {}
        advisor_candidate = f"originals/{source['zipSha256']}-{source['zipName']}"
        if advisor_candidate in advisor_disk:
            claimed_advisor.add(advisor_candidate)
            candidates[f'headteacher/{advisor_candidate}'] = advisor_disk[advisor_candidate]
        if not identity:
            fail('attachment_identity', source['zipName'], '原件记录或上传回执的附件 ID、大小或摘要不符', topic)
        summary['originals']['id'] = attachment_id

        if len(by_course[topic]) != 1:
            fail('course_identity', topic, '必须存在且仅存在一门同名课程', topic)
            continue
        course = by_course[topic][0]
        cid = course['id']
        if cid not in course_dirs:
            fail('course_identity', topic, '课程 ID 缺少对应普通目录', topic)
            continue
        directory = workspace / course_dirs[cid]
        summary.update(courseId=cid, directoryName=course_dirs[cid], teacherId=course.get('teacherId'))

        actual = defaultdict(list)
        documents = {}
        actual_dirs = set()

        def add_actual(name, file, disk, *, asset=False, collection=None):
            size, checksum = sha(file)
            entry = {'path': name, 'diskPath': disk, 'size': size, 'sha256': checksum,
                     'asset': asset, 'collection': collection}
            actual[name].append(entry)
            return entry

        groups = course.get('collections', [])
        groups_by_id = {g['id']: g for g in groups if safe_path(g.get('id')) and HEX.fullmatch(g['id'])}
        if len(groups_by_id) != len(groups) or course.get('collectionHistory'):
            fail('collection_identity', 'source-collections', '存在无效、重复或历史集合', topic)
        collection_root = directory / 'source-collections'
        physical_files, physical_dirs, special = files_under(collection_root)
        for name in special:
            fail('unverified', f'source-collections/{name}', '归档存在非普通条目', topic)
        seen_collections = {name for name in physical_dirs if '/' not in name}
        disk_groups = defaultdict(dict)
        for name, file in physical_files.items():
            group_id, sep, rel = name.partition('/')
            if sep:
                disk_groups[group_id][rel] = file
            elif not (name.endswith('.json') and name[:-5] in groups_by_id):
                fail('extra_archive_file', f'source-collections/{name}', '集合根多出文件', topic)
        mounts = {gid:f'source-collections/{gid}' for gid in groups_by_id}
        directories = {gid:{name.removeprefix(f'{gid}/') for name in physical_dirs
                            if name.startswith(f'{gid}/')} for gid in seen_collections}
        for gid, group in groups_by_id.items():
            mount = group.get('mount')
            if mount is None:
                continue
            target = directory / mount
            if not safe_path(mount) or mount.startswith('.') or target.resolve()!=target or not target.is_dir():
                fail('collection_directory', mount, '原位登记目录缺失或无效', topic)
                continue
            if gid in seen_collections or mount in mounts.values():
                fail('unexpected_collection', mount, '集合目录重复', topic)
                continue
            files, dirs, unusual = files_under(target)
            for name in unusual:
                fail('unverified', f'{mount}/{name}', '原位资料存在非普通条目', topic)
            seen_collections.add(gid)
            disk_groups[gid], directories[gid], mounts[gid] = files, dirs, mount
        for name in sorted(seen_collections - groups_by_id.keys()):
            fail('unexpected_collection', f'source-collections/{name}', '磁盘存在未登记集合', topic)
        for name in sorted(groups_by_id.keys() - seen_collections):
            fail('collection_missing', mounts[name], '集合目录缺失', topic)

        for gid in sorted(seen_collections | groups_by_id.keys()):
            manifest_file = physical_files.get(f'{gid}.json')
            group = groups_by_id.get(gid, {})
            manifest = read_json(manifest_file) if manifest_file else {}
            rows = manifest.get('files', [])
            manifest_paths = {row['relative']: row for row in rows if safe_path(row.get('relative'))}
            if group and (not manifest_file or manifest.get('id') != gid or not rows or len(rows) != len(manifest_paths)):
                fail('collection_manifest', f'source-collections/{gid}.json', '集合清单缺失、空或路径重复', topic)
            skipped = {row['relative']: row['reason'] for row in manifest.get('skipped', [])}
            for name, reason in skipped.items():
                if source['expectedSkipped'].get(name) != reason:
                    fail('unexpected_skip', name, reason, topic)
            group_disk = disk_groups[gid]
            group_dirs = directories.get(gid, set())
            actual_dirs.update(group_dirs)
            expected_group_dirs = set(manifest.get('emptyDirectories', []))
            for name in set(manifest_paths) | expected_group_dirs:
                expected_group_dirs.update(covered_paths(name))
            if group:
                for name in sorted(group_dirs ^ expected_group_dirs):
                    fail('collection_directory', f'source-collections/{gid}/{name}', '目录与集合清单不符', topic)
                for name in sorted(group_disk.keys() ^ manifest_paths.keys()):
                    fail('collection_inventory', f'source-collections/{gid}/{name}', '文件与集合清单不符', topic)
                count = sum(row.get('asset') is True for row in manifest_paths.values())
                if (group.get('assets') != count or group.get('documents') != len(manifest_paths) - count
                        or group.get('skipped') != len(skipped) or group.get('count') != len(manifest_paths)):
                    fail('collection_totals', f'source-collections/{gid}.json', '分类计数与实际集合清单不符', topic)
            for name, file in group_disk.items():
                row = manifest_paths.get(name, {})
                disk = f"{mounts.get(gid, f'source-collections/{gid}')}/{name}"
                entry = add_actual(name, file, disk, asset=row.get('asset'), collection=gid)
                if reported(row) != reported(entry):
                    fail('manifest_digest', disk, '实际文件与集合清单 SHA-256 或大小不符', topic)
                if name in expected and row.get('asset') is not expected[name]['asset']:
                    fail('classification', name, '文档／配图分类与基线不符', topic)
                if row.get('asset') is False:
                    documents[(gid, name)] = entry

        original_files, original_dirs, special = files_under(directory / 'originals')
        originals = {f'originals/{name}': file for name, file in original_files.items()
                     if not any(f'originals/{name}'.startswith(mount+'/') for mount in mounts.values())}
        # Only the expected package at its canonical path in the expected course
        # can be a course-side original. It cannot also be part of course materials.
        retained_path = f"originals/{source['zipSha256']}-{source['zipName']}"
        if retained_path in originals:
            candidates[f'{directory.name}/{retained_path}'] = originals.pop(retained_path)
        verified = identity and len(candidates) == 1
        if not candidates:
            fail('original_missing', source['zipName'], '班主任空间和目标课程均缺少原包', topic)
        elif len(candidates) != 1:
            fail('original_duplicate', source['zipName'], '班主任空间和课程同时保留了原包', topic)
        for location, file in candidates.items():
            size, checksum = sha(file)
            matches = (size, checksum) == source_signature
            disk = file.stat()
            summary['originals']['entries'].append({'path': location, 'size': size, 'sha256': checksum,
                'allocatedBytes': disk.st_blocks * 512, 'inode': disk.st_ino, 'device': disk.st_dev, 'matches': matches})
            if not matches:
                verified = False
                fail('original_digest', location, '原包的 SHA-256 或字节数与上传基线不符', topic)
        owner = incoming.get('locationCourseId')
        if owner != cid or incoming_path != retained_path:
            fail('original_location', source['zipName'], '来源登记未指向目标课程中的原件', topic)
        if candidates and not any(location.startswith(directory.name + '/') for location in candidates):
            fail('original_not_assigned', source['zipName'], '原件还在班主任空间', topic)
        summary['originals']['locationCourseId'] = owner
        summary['originals']['verified'] = verified
        for name in special:
            fail('unverified', f'originals/{name}', '单件归档存在非普通条目', topic)
        indexed, standalone = Counter(), set()
        materials = course['materials']
        if len({row.get('id') for row in materials}) != len(materials) or any(not row.get('id') for row in materials):
            fail('material_identity', 'materials', '资料 ID 缺失或重复', topic)
        for material in materials:
            relative = material.get('relativePath')
            material_id = material.get('id')
            locations = material.get('locations') or []
            if len(locations)>1:
                fail('material_identity', relative, '多个原件路径被合成了一条资料', topic)
            name = material.get('name')
            if not safe_path(relative) or not HEX.fullmatch(material.get('sha256') or ''):
                fail('unverified_material', relative or name, '单件或索引记录无安全路径或 SHA-256', topic)
            if relative == retained_path:
                fail('original_indexed', relative, '原包是出处，不能登记为学习资料', topic)
            elif relative in originals:
                standalone.add(relative)
                valid_name = safe_path(name) and '/' not in name
                entry = add_actual(name if valid_name else relative, originals[relative], relative)
                if reported(entry) != reported(material):
                    fail('standalone_digest', relative, '单件实际 SHA-256 或大小与资料记录不符', topic)
                if not valid_name:
                    fail('unverified_material', relative, '单件资料缺少明确原始文件名', topic)
            elif not locations or relative not in {
                f"{mounts.get(loc['collection'])}/{loc['relative']}" for loc in locations}:
                fail('unassigned_material', relative or name, '资料记录未归属有效归档文件', topic)
            for location in locations:
                key = location['collection'], location['relative']
                indexed[key] += 1
                row = documents.get(key)
                if not row or reported(material) != reported(row):
                    fail('material_location', f'{key[0]}/{key[1]}', f'资料索引 {material_id} 指向错误或缺失文件', topic)
        for relative in sorted(originals.keys() - standalone):
            fail('extra_archive_file', relative, '未被单件资料认领的实际文件', topic)
        unmounted_dirs = {name for name in original_dirs if not any(
            f'originals/{name}' == mount or f'originals/{name}'.startswith(mount+'/') for mount in mounts.values())}
        for name in sorted(unmounted_dirs - {p for rel in original_files for p in covered_paths(rel)}):
            fail('extra_archive_directory', f'originals/{name}', '单件归档存在额外空目录', topic)
        if indexed != Counter({key: 1 for key in documents}):
            for key in sorted(indexed.keys() | documents.keys()):
                if indexed[key] != int(key in documents):
                    fail('document_index', f'{key[0]}/{key[1]}', '资料索引路径缺失或重复', topic)
        index = directory / 'INDEX.md'
        if index.is_symlink() or not index.is_file():
            fail('index_missing', 'INDEX.md', '课程资料索引文件缺失', topic)
        else:
            body = index.read_text(encoding='utf-8')
            match = re.search(r'^<!-- MENTORY:CATALOG:START -->\n(.*?)^<!-- MENTORY:CATALOG:END -->$',
                              body, flags=re.M | re.S)
            catalog = match[1] if match else ''
            links = Counter((unquote(relative), digest) for relative, digest in re.findall(
                r'^- 原件：\[打开文件\]\(([^)]*)\)\n(?:(?!^- 原件：).)*?^- SHA-256：([a-f0-9]{64})$',
                catalog, flags=re.M | re.S))
            expected_links = Counter((material.get('relativePath'), material.get('sha256')) for material in materials)
            summary['indexLinks'] = sorted(relative for relative, _ in links)
            if (not match or f'本索引收录资料 {indexed_records} 份。' not in catalog
                    or links != expected_links or not catalog.startswith(f'# {topic}：资料索引\n')):
                fail('index_content', 'INDEX.md', '资料索引缺少正确的标题、数量、原件链接或摘要', topic)
            for relative, digest in (expected_links - links):
                fail('index_link', str(relative), f'资料索引没有对应原件及摘要 {digest}', topic)
        if len(materials) != indexed_records:
            fail('student_record_count', 'materials', '资料记录数与基线不同', topic)
        expected_dirs = {folder for name in expected.keys() | set(source['emptyDirectories'])
                         for folder in covered_paths(name)} | set(source['emptyDirectories'])
        for name in sorted(expected_dirs ^ actual_dirs):
            fail('archive_directory', name, '归档目录缺失或额外出现', topic)

        differences = compare(expected, actual)
        problem = {'missing': '归档中找不到该原包路径', 'extra': '本课多出原包未包含的副本',
                   'changed': '实际字节大小或 SHA-256 与原 ZIP 不符', 'renamed': '原包相对路径已改变'}
        for key, rows in differences.items():
            for row in rows:
                disk = row.get('diskPath')
                fail(key, row.get('original', row['path']), problem[key] + (f' / {disk}' if disk else ''), topic)
        summary['differences'] = differences
        summary['matchedMembers'] = [{
            'zipMember': name, 'diskPath': f"{directory.name}/{row['diskPath']}",
            'sourceSha256': item['sha256'], 'diskSha256': row['sha256'], 'size': row['size'],
        } for name, item in sorted(expected.items()) if (row := next(
            (entry for entry in actual.get(name, []) if reported(entry) == reported(item)), None))]
        summary['exactPaths'] = len(summary['matchedMembers'])
        summary['physicalPaths'] = sum(map(len, actual.values()))
        summary['indexedRecords'] = len(materials)

    for name in sorted(advisor_disk.keys() - claimed_advisor):
        fail('extra_advisor_file', name, '班主任空间存在未认领的副本')
    source_bytes = sum(source['zipBytes'] for source in baseline.values())
    retained = [entry for course in results for entry in course['originals']['entries']]
    claimed_originals = {entry['path'] for entry in retained}
    by_size = defaultdict(dict)
    for name, source in baseline.items():
        by_size[source['zipBytes']][source['zipSha256']] = name
    # A second copy can also be misplaced outside either canonical original
    # directory. Size is only a cheap prefilter before checking its actual bytes.
    for owner in [headteacher, *(workspace / name for name in course_dirs.values())]:
        records, _, _ = files_under(owner)
        for relative, file in records.items():
            location = f'{owner.name}/{relative}'
            if location in claimed_originals:
                continue
            info = file.stat()
            if info.st_size not in by_size:
                continue
            size, checksum = sha(file)
            topic = by_size[size].get(checksum)
            if topic is not None:
                fail('original_elsewhere', location, '在登记的原件位置之外发现同一份 ZIP', topic)
                retained.append({'path':location, 'size':size, 'sha256':checksum,
                                 'allocatedBytes':info.st_blocks*512, 'inode':info.st_ino, 'device':info.st_dev})
    original_storage = {'sourceBytes': source_bytes, 'retainedBytes': sum(x['size'] for x in retained),
                        'allocatedBytes': sum(x['allocatedBytes'] for x in retained), 'entries': retained}
    return {'observationsComplete': True, 'issues': issues, 'courses': results,
            'uploadTemps': sorted(upload_temps),
            'originalStorage': original_storage,
            'workspaceId': state.get('workspaceId')}


def main():
    cli = argparse.ArgumentParser()
    for arg in ('workspace', 'baseline', 'uploads', 'output'):
        cli.add_argument(f'--{arg}', type=Path, required=True)
    args = cli.parse_args()
    try:
        result = audit(args.workspace, read_json(args.baseline), read_json(args.uploads))
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as error:
        result = {'observationsComplete': False, 'issues': [{'code': 'unverified', 'course': None,
                  'path': '审计输入', 'detail': f'{type(error).__name__}: {error}'}]}
    with args.output.open('x', encoding='utf-8') as file:
        json.dump(result, file, ensure_ascii=False, indent=2)
        file.write('\n')
    print(f"已输出磁盘对照，记录 {len(result['issues'])} 项差异或异常。")
    if result['issues']:
        first = result['issues'][0]
        print(f"{first.get('course') or ''} {first['path']} {first['detail']}")
    return 0 if result['observationsComplete'] else 2


if __name__ == '__main__':
    raise SystemExit(main())
