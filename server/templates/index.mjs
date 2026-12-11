import { readFile } from 'node:fs/promises';

const cache = new Map();

export async function roleTemplates(role) {
  role = role === 'advisor' ? 'advisor' : 'tutor';
  if (!cache.has(role)) {
    const files = {onboarding:'onboarding.md', teaching:'teaching.md', identity:'identity.md'};
    if (role === 'tutor') files.teacherInstructions = 'AGENTS.teacher.md';
    else files.instructions = 'AGENTS.md';
    cache.set(role, Promise.all(Object.entries(files).map(async ([key, name]) =>
      [key, await readFile(new URL(`./${role}/${name}`, import.meta.url), 'utf8')]
    )).then(Object.fromEntries));
  }
  return cache.get(role);
}

export function fillTemplate(template, values) {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (_, key) => values[key] ?? '');
}
