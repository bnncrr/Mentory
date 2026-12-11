import {escapeHtml as esc} from './text-utils.js';
import {pathParts} from './material-index.js';

const folderIcon = '<svg class="ui-glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7V5h7l2 3h9v11H3z"/></svg>';

export function directoryRows({folders,files,more}, search) {
  const rows=folders.map(folder=>{
    const label=search?folder.path:folder.name;
    return `<button class="reader-entry" data-reader-folder="${esc(folder.path)}"><span class="reader-folder-mark">${folderIcon}</span><span>${esc(label)}</span><span class="reader-chevron" aria-hidden="true">›</span></button>`;
  });
  for(const file of files){
    const ext=file.name.includes('.')?file.name.split('.').at(-1).toUpperCase().slice(0,5):'FILE';
    rows.push(`<button class="reader-entry" data-reader-open="${esc(file.id)}" data-entry-path="${esc(file.path)}" title="${esc(file.path)}"${file.redacted?' data-showcase-protected':''}><span class="reader-file-mark" aria-hidden="true">${esc(ext)}</span><span>${esc(file.name)}${search&&file.folder?`<small>${esc(file.folder)}</small>`:''}</span></button>`);
  }
  if(more)rows.push('<button class="secondary-button" data-reader-more>显示更多</button>');
  return rows.join('');
}

export function directoryCrumbs(path) {
  const parts=pathParts(path);
  return ['<button data-reader-folder="">全部资料</button>',...parts.map((part,i)=>`<span aria-hidden="true">/</span><button data-reader-folder="${esc(parts.slice(0,i+1).join('/'))}">${esc(part)}</button>`)].join('');
}
