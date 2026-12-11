import {readFile, stat} from 'node:fs/promises';
import {dirname, isAbsolute, relative, resolve, sep} from 'node:path';
import {defineTool} from '@deepseek-ai/dsh-tools';

export const name = 'mentory-office-dependencies';
export const inject = ['tools'];

function installedPath(root, value) {
  if (typeof value !== 'string' || isAbsolute(value)) {
    throw new Error('Mentory 的 Office 环境记录无效。请重新运行 scripts/setup-office.sh。');
  }
  const target = resolve(root, value);
  const location = relative(root, target);
  if (!location || location === '..' || location.startsWith('..' + sep)) {
    throw new Error('Mentory 的 Office 环境记录无效。请重新运行 scripts/setup-office.sh。');
  }
  return target;
}

export function apply(ctx, {manifest, pnpm, nodePackages}) {
  ctx.tools.register(defineTool({
    name: 'load_workspace_dependencies',
    description: '查询 Mentory Office 创作环境中 Python、Node、pnpm 和本地库的绝对路径。内含 python-docx、python-pptx、openpyxl、Pillow、pandas 和 XlsxWriter。若课程或学生指定了环境，优先采用其指定环境。工具只读，不安装包，不更改 PATH。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          python: {type: 'string', required: true},
          pythonPackages: {type: 'string', required: true},
          pythonDistributions: {type: 'object', required: true, additionalProperties: true},
          node: {type: 'string', required: true},
          nodePackages: {type: 'string', required: true},
          pnpm: {type: 'string', required: true},
        },
      },
      render: (_args, value) => [{type: 'text', text: JSON.stringify(value, null, 2)}],
    },
    presentCall: () => ({card: 'generic', title: 'Office 工作区依赖', kind: 'read'}),
    async execute(_args, {signal}) {
      const report = JSON.parse(await readFile(manifest, {encoding: 'utf8', signal}));
      const root = dirname(manifest);
      const python = installedPath(root, report.python);
      const pythonPackages = installedPath(root, report.pythonPackages);
      if (!(await stat(python)).isFile() || !(await stat(pythonPackages)).isDirectory()) {
        throw new Error('Mentory 的 Office 环境不完整。请重新运行 scripts/setup-office.sh。');
      }
      return {python, pythonPackages, pythonDistributions: report.pythonDistributions,
        node: process.execPath, pnpm, nodePackages};
    },
  }));
}
