import path from 'node:path';

export const materialMimeTypes = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.zip': 'application/zip',
  '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.tsv': 'text/tab-separated-values',
  '.py': 'text/plain; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
};
export const maxMaterialBytes = 50 * 1024 * 1024;
export const isMaterialImage = name => materialMimeTypes[path.extname(name.normalize('NFKC')).toLowerCase()]?.startsWith('image/') === true;

export function materialExtraction(record) {
  if (record.textPath) return 'searchable';
  if (record.extractionKind === 'scanned-pdf') return 'scanned-pdf';
  return 'no-text';
}
const invalid = message => Object.assign(new Error(message), { status: 400, code: 'UNSUPPORTED_MATERIAL' });
export const isCredentialMaterialName=name=>/^(?:deepseek|credentials?|secrets?|api[-_ ]?key)(?:\.[^.]+)?$/i.test(name.normalize('NFKC'));

export function safeMaterialName(input) {
  const basename = path.basename(String(input || '').replaceAll('\\', '/')).normalize('NFKC');
  let name = basename.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '-').replace(/^\.+/, '');
  const ext = path.extname(name);
  if (!Object.hasOwn(materialMimeTypes, ext.toLowerCase())) throw invalid('请使用 PDF、文本、Office 文档、图片或 ZIP 压缩包');
  let stem = '', length = Buffer.byteLength(ext);
  for (const char of name.slice(0, -ext.length)) {
    length += Buffer.byteLength(char);
    if (length > 180) break;
    stem += char;
  }
  name = stem + ext;
  if (!name || isCredentialMaterialName(name)) throw invalid('请使用 PDF、文本、Office 文档、图片或 ZIP 压缩包；凭据文件不能导入');
  return name;
}


export function materialRename(name, original) {
  const next=String(name||'').trim();
  if(!next || next.normalize('NFKC')!==safeMaterialName(next) ||
      path.extname(next).toLowerCase()!==path.extname(original).toLowerCase())
    throw Object.assign(new Error('请保留原扩展名，并使用合法的文件名。'),{status:400});
  return next;
}
