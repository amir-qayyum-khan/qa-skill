// Questions the agents could not answer themselves (how to open the feature, which account, safe data).
// Usage:
//   node flow.mjs <runDir> pending          print unanswered questions from <runDir>/questions.json as JSON
//   node flow.mjs <runDir> save <id> <answer...>   store an answer in the project's qa.config.json under flow.<feature>.<id>
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, projectsDir, readJson, isMain } from '../lib/util.mjs';

/**
 * Questions in questions.json that the config has no answer for yet.
 * @param {{id:string}[]} questions
 * @param {Record<string,{answer:string}>|undefined} answered config flow.<feature>
 * @returns {object[]}
 */
export function pendingQuestions(questions, answered) {
  return (Array.isArray(questions) ? questions : []).filter((q) => q?.id && q.question && !answered?.[q.id]);
}

/**
 * Write one answer into the raw (unexpanded) project config.
 * @param {string} project folder under projects/
 * @param {string} feature config feature key
 * @param {string} id question id
 * @param {string} question the question text, kept so a person can read the config
 * @param {string} answer
 */
export function saveAnswer(project, feature, id, question, answer) {
  const file = join(projectsDir(), project, 'qa.config.json');
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  raw.flow ??= {};
  raw.flow[feature] ??= {};
  raw.flow[feature][id] = { question, answer };
  writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
}

if (isMain(import.meta.url)) {
  const [runDir, cmd, id, ...answer] = process.argv.slice(2);
  try {
    const run = readJson(join(runDir, 'run.json'));
    if (cmd === 'pending') {
      const cfg = loadConfig(run.project);
      const file = join(runDir, 'questions.json');
      const list = pendingQuestions(existsSync(file) ? readJson(file, []) : [], cfg.flow?.[run.feature]);
      console.log(JSON.stringify(list));
    } else if (cmd === 'save' && id && answer.length) {
      const q = (readJson(join(runDir, 'questions.json'), []) || []).find((x) => x.id === id);
      saveAnswer(run.project, run.feature, id, q?.question ?? id, answer.join(' '));
      console.log(`saved ${id}`);
    } else {
      console.log('usage: flow.mjs <runDir> pending | save <id> <answer>');
      process.exitCode = 1;
    }
  } catch (e) {
    console.log(`flow error: ${e.message}`);
    process.exitCode = 1;
  }
}
