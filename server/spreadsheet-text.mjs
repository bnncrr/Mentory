import {runLocalTool as exec} from './local-tools.mjs';
import path from 'node:path';
import { SaxesParser } from 'saxes';

const localName = name => name.split(':').at(-1);
function readXml(xml, { open, text, close }) {
  const parser = new SaxesParser();
  parser.on('doctype', () => { throw Error('工作簿不支持 DTD'); });
  if (open) parser.on('opentag', tag => open(localName(tag.name), tag.attributes));
  if (text) { parser.on('text', text); parser.on('cdata', text); }
  if (close) parser.on('closetag', tag => close(localName(tag.name)));
  parser.write(xml).close();
}

export async function spreadsheetText(filename) {
  const entries = new Set((await exec('unzip', ['-Z1',filename], {timeout:10000,maxBuffer:2*1024*1024})).stdout.trimEnd().split('\n'));
  let budget = 30 * 1024 * 1024;
  async function entry(name) {
    if (!entries.has(name) || /[?*\[\]\\]/.test(name)) throw Error('未找到工作表');
    const { stdout } = await exec('unzip',['-p', filename, name],{timeout:15000,maxBuffer:Math.min(10*1024*1024,budget)});
    budget -= Buffer.byteLength(stdout);
    if (budget <= 0) throw Error('工作簿超过文字提取上限');
    return stdout;
  }
  const parts = new Map(), sheets = [], strings = [];
  readXml(await entry('xl/_rels/workbook.xml.rels'), {open(tag, a) {
    if (tag !== 'Relationship' || a.TargetMode === 'External' || !a.Type?.endsWith('/worksheet')) return;
    const target = path.posix.normalize(a.Target.startsWith('/') ? a.Target.slice(1) : path.posix.join('xl',a.Target));
    if (target.startsWith('xl/worksheets/')) parts.set(a.Id,target);
  }});
  readXml(await entry('xl/workbook.xml'), {open(tag,a) {
    if (tag !== 'sheet') return;
    const id = Object.entries(a).find(([key]) => key.endsWith(':id'))?.[1];
    if (parts.has(id)) sheets.push({title:a.name,path:parts.get(id)});
  }});
  if (!sheets.length || sheets.length > 100) throw Error('工作表数量超出读取范围');
  if (entries.has('xl/sharedStrings.xml')) {
    let item, active = false, phonetic = false;
    readXml(await entry('xl/sharedStrings.xml'), {
      open(tag) { if (tag === 'si') item = ''; if (tag === 'rPh') phonetic = true; active = tag === 't' && !phonetic; },
      text(value) { if (active) item += value; },
      close(tag) { if (tag === 'si') strings.push(item); if (tag === 'rPh') phonetic = false; active = false; },
    });
  }
  const output = [];
  for (const sheet of sheets) {
    output.push(`## 工作表 ${sheet.title}\n`);
    let cell, field, row = [];
    readXml(await entry(sheet.path), {
      open(tag,attrs) {
        if (tag === 'c') cell = { ref:attrs.r || '', type:attrs.t, value:'', formula:'', inline:'' };
        if (tag === 'rPh' && cell) cell.phonetic = true;
        field = { v:'value', f:'formula', t:'inline' }[tag];
      },
      text(value) { if (cell && field && !cell.phonetic) cell[field] += value; },
      close(tag) {
        if (tag === 'c' && cell) {
          let value = cell.type === 's' ? (strings[Number(cell.value)] ?? '') : cell.type === 'inlineStr' ? cell.inline : cell.value;
          if (cell.type === 'b') value = cell.value === '1' ? 'TRUE' : 'FALSE';
          if (cell.formula) value = `=${cell.formula}${value ? ' （缓存值 '+value+'）' : ''}`;
          if (value) row.push(`${cell.ref}: ${value}`);
          cell = null;
        }
        if (tag === 'rPh' && cell) cell.phonetic = false;
        if (tag === 'row' && row.length) { output.push(row.join(' | ')); row = []; }
        field = null;
      },
    });
    output.push('');
  }
  return output.join('\n');
}
